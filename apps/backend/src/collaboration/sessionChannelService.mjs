import { createCollaborationTimelinePresentation } from "./collaborationTimelinePresentation.mjs";
import { requireAccess, taskLineage } from "../domain/sessionAuthorization.mjs";
import { generatedEntityTitle } from "../domain/entityTitlePolicy.mjs";
import { randomUUID } from "node:crypto";

const CHANNEL_STATUSES = new Set(["pending_authorization", "active", "revoked", "legacy_unresolved"]);
const MESSAGE_KINDS = new Set(["message", "question", "update"]);

export class SessionChannelService {
  constructor({ store, collaborationCore, clock = () => new Date().toISOString(), idFactory = randomUUID } = {}) {
    if (!store || !collaborationCore) {
      throw new TypeError("SessionChannelService requires store and collaborationCore.");
    }
    this.store = store;
    this.collaborationCore = collaborationCore;
    this.clock = clock;
    this.idFactory = idFactory;
  }

  requestChannel(input = {}) {
    return this.#requestChannel(input, false);
  }

  previewChannelRequest(input) {
    return this.#requestChannel(input, true);
  }

  #requestChannel(input, preview) {
    const source = this.#requireActiveLogicalSession(input.requestingSessionId, "requestingSessionId");
    const recipient = input.recipientSessionId
      ? this.#requireLogicalSession(input.recipientSessionId, "recipientSessionId")
      : null;
    if (recipient && recipient.logicalSessionId === source.logicalSessionId) {
      throw channelError("CHANNEL_SELF_TARGET_FORBIDDEN", "A Session cannot open a Channel to itself.");
    }
    const body = requiredText(input.body, "body");
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    const existingRequest = this.store.records.sessionChannel.requestReceipt(source.logicalSessionId, idempotencyKey);
    if (existingRequest) {
      const presented = this.#presentRequest(existingRequest);
      if (!sameChannelRequest(presented, input, recipient?.logicalSessionId ?? null)) {
        throw channelError(
          "CHANNEL_IDEMPOTENCY_CONFLICT",
          "This Channel idempotency key was already used with different request parameters.",
          409
        );
      }
      if (preview) return null;
      const resolved = this.tryConfirmPendingPolicyRequest(presented, input);
      if (resolved) return resolved;
      const authorization = presented.status === "confirmed" && this.store.records.sessionChannel.authorizationPolicy(presented.requestId);
      if (authorization) {
        return this.authorizedSendReceipt(presented, input, authorization.policy);
      }
      return presented;
    }

    const requiresExplicitConfirmation = input.requiresExplicitConfirmation === true;
    if (recipient && !requiresExplicitConfirmation) {
      const active = this.findActiveChannel(source.logicalSessionId, recipient.logicalSessionId);
      if (active) {
        if (preview) return null;
        const sent = this.sendMessage({
          channelId: active.channelId,
          senderSessionId: source.logicalSessionId,
          body,
          messageKind: input.messageKind,
          deliveryIntent: input.deliveryIntent,
          inReplyToMessageId: input.inReplyToMessageId,
          idempotencyKey
        });
        return { status: "sent", routeAuthorization: "active_channel", channel: active, ...sent };
      }
    }
    if (optionalText(input.inReplyToMessageId)) {
      throw channelError(
        "CHANNEL_REPLY_REQUIRES_ACTIVE_CHANNEL",
        "A reply can only reference a message in an already active Channel.",
        409
      );
    }

    const requestId = optionalText(input.requestId) ?? `channel_request:${this.idFactory()}`;
    const timestamp = this.clock();
    const request = {
      body,
      messageKind: normalizeMessageKind(input.messageKind),
      deliveryIntent: normalizeDeliveryIntent(input.deliveryIntent),
      inReplyToMessageId: optionalText(input.inReplyToMessageId),
      targetProjectId: optionalText(input.targetProjectId),
      sessionAgentId: optionalText(input.sessionAgentId),
      taskId: optionalText(input.taskId),
      title: channelTitle(input, recipient?.logicalSessionId),
      summary: optionalText(input.summary) ?? body,
      ...(requiresExplicitConfirmation ? { requiresExplicitConfirmation: true } : {}),
      sourceContext: this.#resourceContext(source.logicalSessionId)
    };
    const authorization = recipient && !requiresExplicitConfirmation ? this.resolveAutomaticAuthorization(source.logicalSessionId, recipient.logicalSessionId) : null;
    if (preview) {
      if (authorization || this.getRequest(requestId)) return null;
      const sessionId = source.legacySessionId;
      const item = createCollaborationTimelinePresentation({store:this.store, sessionChannelService:this})
        .sessionChannelAuthorizationTimelineItem({requestId, request, requestingSessionId:source.logicalSessionId,
          requestedRecipientSessionId:recipient?.logicalSessionId, createdAt:timestamp, status:"pending"}, sessionId);
      return {sessionId,item,requestingSessionId:source.logicalSessionId,createdAt:timestamp};
    }
    let confirmed;
    this.store.runInTransaction(() => {
    this.store.records.sessionChannel.insertRequest({
      requestId,
      requestingSessionId: source.logicalSessionId,
      requestedRecipientSessionId: recipient?.logicalSessionId ?? null,
      requestJson: JSON.stringify(request),
      idempotencyKey,
      createdAt: timestamp
    });
    if (authorization) {
      confirmed = this.confirmRequest(requestId, {}, authorization);
    }
    });
    this.store.scheduleSave();
    if (confirmed) return this.authorizedSendReceipt(confirmed, input, authorization.type);
    return this.getRequest(requestId);
  }

  resolveParentChildAuthorization(sourceId, recipientId) {
    const sourceLogical = this.#requireActiveLogicalSession(sourceId, "sourceSessionId");
    const recipientLogical = this.#requireLogicalSession(recipientId, "recipientSessionId");
    const source = this.#resourceContext(sourceLogical.logicalSessionId), recipient = this.#resourceContext(recipientLogical.logicalSessionId);
    if (!source.taskId || !recipient.taskId || !source.projectId || source.projectId !== recipient.projectId) return null;
    const sourceTask = this.store.getTask(source.taskId), recipientTask = this.store.getTask(recipient.taskId);
    if (!sourceTask || !recipientTask) return null;
    const parent = recipientTask.parent_task_id === sourceTask.id ? sourceTask : recipientTask;
    const child = recipientTask.parent_task_id === sourceTask.id ? recipientTask : sourceTask;
    if (!parent || !child || child.parent_task_id !== parent.id
      || parent.project_id !== child.project_id || parent.project_id !== source.projectId
      || parent.archived || child.archived || parent.deletion_status || child.deletion_status
      || sourceTask.current_session_id !== sourceLogical.legacySessionId
      || recipientTask.current_session_id !== recipientLogical.legacySessionId) return null;
    const [a,b] = canonicalPair(sourceLogical.logicalSessionId,recipientLogical.logicalSessionId);
    if (this.store.records.sessionChannel.revokedPair(a, b)) return null;
    return {type:"parent_child_policy",parentTaskId:parent.id,childTaskId:child.id,
      sourceSessionId:sourceLogical.logicalSessionId,recipientSessionId:recipientLogical.logicalSessionId};
  }

  taskLineage(taskId, projectId) {
    return taskLineage(this.store,this.store.getTask(taskId),projectId);
  }

  resolveTaskFamilyAuthorization(sourceId, recipientId) {
    const source=this.#requireActiveLogicalSession(sourceId,"sourceSessionId");
    const recipient=this.#requireLogicalSession(recipientId,"recipientSessionId");
    const a=this.#resourceContext(source.logicalSessionId),b=this.#resourceContext(recipient.logicalSessionId);
    if(!a.taskId || !b.taskId || !a.projectId || a.projectId!==b.projectId) return null;
    const sourceLine=this.taskLineage(a.taskId,a.projectId), recipientLine=this.taskLineage(b.taskId,b.projectId);
    if(!sourceLine || !recipientLine || sourceLine.rootId!==recipientLine.rootId ||
       (!sourceLine.ancestors.has(b.taskId) && !recipientLine.ancestors.has(a.taskId))) return null;
    for (const id of new Set([...sourceLine.ancestors, ...recipientLine.ancestors])) {
      const task=this.store.getTask(id);
      if(task.archived || task.deletion_status) return null;
    }
    const first=this.store.getTask(a.taskId),second=this.store.getTask(b.taskId),rootId=sourceLine.rootId;
    if(first?.current_session_id!==source.legacySessionId
      || second?.current_session_id!==recipient.legacySessionId) return null;
    const [x,y]=canonicalPair(source.logicalSessionId,recipient.logicalSessionId);
    if(this.store.records.sessionChannel.revokedPair(x, y)) return null;
    // Reuse the existing policy receipt type; no new persistent policy payload.
    return {type:"parent_child_policy",parentTaskId:rootId,childTaskId:second.id,
      sourceSessionId:source.logicalSessionId,recipientSessionId:recipient.logicalSessionId};
  }

  resolveAutomaticAuthorization(sourceId, recipientId) {
    const parentChild = this.resolveParentChildAuthorization(sourceId, recipientId);
    if (parentChild) return parentChild;
    const family=this.resolveTaskFamilyAuthorization(sourceId,recipientId);
    if(family) return family;
    if (this.store.collaborationSettings().requireFirstMessageConfirmation) return null;
    const [a, b] = canonicalPair(sourceId, recipientId);
    // Disabling first-contact prompts never reverses an explicit revocation.
    if (this.store.records.sessionChannel.revokedPair(a, b)) return null;
    return { type: "first_message_confirmation_disabled", sourceSessionId: sourceId, recipientSessionId: recipientId };
  }

  tryConfirmPendingPolicyRequest(request, input) {
    // Retry-driven repair only. Never replay historical/rejected requests or
    // resolve a missing recipient by choosing another Task's current Session.
    if (request.status !== "pending" || !request.requestedRecipientSessionId ||
        request.request.requiresExplicitConfirmation || input.requiresExplicitConfirmation === true) return null;
    const evidence = this.resolveAutomaticAuthorization(request.requestingSessionId, request.requestedRecipientSessionId);
    if (!evidence) return null;
    const confirmed = this.confirmRequest(request.requestId, {}, evidence);
    return confirmed.status === "confirmed" ? this.authorizedSendReceipt(confirmed, input, evidence.type) : confirmed;
  }

  authorizedSendReceipt(request, input, policy) {
    const sent = this.sendMessage({channelId:request.channelId,senderSessionId:request.requestingSessionId,
      body:input.body,messageKind:input.messageKind,deliveryIntent:input.deliveryIntent,
      inReplyToMessageId:input.inReplyToMessageId,idempotencyKey:input.idempotencyKey});
    return {status:"sent",routeAuthorization:policy,requestId:request.requestId,...sent};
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
    // Read and decide under the same Store transaction as all existing writes.
    // Concurrent user/policy confirmation must not create a second first message.
    this.store.runInTransaction(() => {
      const request = this.getRequest(requestId);
      if (!request) throw channelError("CHANNEL_REQUEST_NOT_FOUND", `Channel request ${requestId} was not found.`, 404);
      if (request.status !== "pending") return;
      const source = this.#requireActiveLogicalSession(request.requestingSessionId, "requestingSessionId");
      const recipientId = target.recipientSessionId ?? request.requestedRecipientSessionId;
      const recipient = this.#requireLogicalSession(recipientId, "recipientSessionId");
      if (evidence?.type === "parent_child_policy") {
        const current = this.resolveParentChildAuthorization(source.logicalSessionId, recipient.logicalSessionId)
          ?? this.resolveTaskFamilyAuthorization(source.logicalSessionId, recipient.logicalSessionId);
        if (!current || ["parentTaskId", "childTaskId", "sourceSessionId", "recipientSessionId"].some(key => current[key] !== evidence[key])) {
          throw channelError("CHANNEL_PARENT_CHILD_BINDING_CHANGED", "The current direct parent/child binding no longer authorizes this Channel.", 409);
        }
        evidence = current;
      }
      if (evidence?.type === "first_message_confirmation_disabled") {
        const current = this.resolveAutomaticAuthorization(source.logicalSessionId, recipient.logicalSessionId);
        if (current?.type !== evidence.type || evidence.sourceSessionId !== source.logicalSessionId
          || evidence.recipientSessionId !== recipient.logicalSessionId) {
          throw channelError("CHANNEL_CONFIRMATION_POLICY_CHANGED", "First-message confirmation is required for this Session pair.", 409);
        }
        evidence = current;
      }
      if (source.logicalSessionId === recipient.logicalSessionId) {
        throw channelError("CHANNEL_SELF_TARGET_FORBIDDEN", "A Session cannot open a Channel to itself.");
      }
      const [sessionAId, sessionBId] = canonicalPair(source.logicalSessionId, recipient.logicalSessionId);
      const timestamp = this.clock();
      let channel = this.findActiveChannel(sessionAId, sessionBId);
      if (!channel) {
        const channelId = `channel:${this.idFactory()}`;
        this.store.records.sessionChannel.insertChannel({
          channelId,
          sessionAId,
          sessionBId,
          requestedBySessionId: source.logicalSessionId,
          authorizedAt: timestamp,
          createdAt: timestamp,
          updatedAt: timestamp
        });
        channel = this.getChannel(channelId);
      }
      this.store.records.sessionChannel.insertAuthorization({
        authorizationId: `channel_authorization:${this.idFactory()}`,
        requestId: request.requestId,
        channelId: channel.channelId,
        requestingSessionId: source.logicalSessionId,
        evidenceJson: JSON.stringify(evidence ?? {}),
        decidedAt: timestamp
      });
      const message = this.#insertMessage(channel, {
        senderSessionId: source.logicalSessionId,
        body: request.request.body,
        messageKind: request.request.messageKind,
        deliveryIntent: request.request.deliveryIntent,
        inReplyToMessageId: request.request.inReplyToMessageId,
        idempotencyKey: request.idempotencyKey,
        resourceContext: {
          sender: this.#resourceContext(source.logicalSessionId),
          recipient: this.#resourceContext(recipient.logicalSessionId)
        }
      }, timestamp);
      this.store.records.sessionChannel.acceptRequest(channel.channelId, recipient.logicalSessionId, message.messageId, timestamp, request.requestId);
    });
    this.store.scheduleSave();
    return this.getRequest(requestId);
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
    const logical = this.#requireLogicalSession(sessionId, "sessionId");
    requireAccess({session:{id:logical.logicalSessionId}},"read");
    const statuses = Array.isArray(options.statuses) && options.statuses.length
      ? options.statuses.map((status) => {
        if (!CHANNEL_STATUSES.has(status)) throw channelError("INVALID_CHANNEL_STATUS", `Unsupported Channel status: ${status}.`);
        return status;
      })
      : ["active"];
    return this.store.records.sessionChannel.channelsWithStatuses(statuses, boundedLimit(options.limit)).map((row) => this.#presentChannel(row));
  }

  sendMessage(input = {}) {
    const channel = this.getChannel(input.channelId);
    if (!channel) throw channelError("CHANNEL_NOT_FOUND", `Channel ${input.channelId} was not found.`, 404);
    if (channel.status !== "active") throw channelError("CHANNEL_NOT_ACTIVE", `Channel ${channel.channelId} is ${channel.status}.`, 409);
    const sender = this.#requireActiveLogicalSession(input.senderSessionId, "senderSessionId");
    requireAccess({session:{id:sender.logicalSessionId}}, "write_channel", channel);
    const existing = this.store.records.sessionChannel.messageReceipt(sender.logicalSessionId, requiredText(input.idempotencyKey, "idempotencyKey"));
    if (existing) {
      const requestedKind = normalizeMessageKind(input.messageKind);
      if (existing.channel_id !== channel.channelId
        || existing.body !== requiredText(input.body, "body")
        || existing.message_kind !== requestedKind
        || existing.delivery_intent !== normalizeDeliveryIntent(input.deliveryIntent)
        || (existing.in_reply_to_message_id ?? null) !== optionalText(input.inReplyToMessageId)) {
        throw channelError(
          "CHANNEL_IDEMPOTENCY_CONFLICT",
          "This Channel message idempotency key was already used with different parameters.",
          409
        );
      }
      return {
        channel,
        message: this.#presentMessage(existing),
        delivery: this.getDeliveryByMessage(existing.message_id),
        idempotentReplay: true
      };
    }
    const timestamp = this.clock();
    let message;
    this.store.runInTransaction(() => {
      message = this.#insertMessage(channel, {
        senderSessionId: sender.logicalSessionId,
        body: input.body,
        messageKind: input.messageKind,
        deliveryIntent: input.deliveryIntent,
        inReplyToMessageId: input.inReplyToMessageId,
        idempotencyKey: input.idempotencyKey,
        resourceContext: input.resourceContext ?? {
          sender: this.#resourceContext(sender.logicalSessionId),
          recipient: this.#resourceContext(peerSessionId(channel, sender.logicalSessionId))
        }
      }, timestamp);
    });
    this.store.scheduleSave();
    return {
      channel: this.getChannel(channel.channelId),
      message,
      delivery: this.getDeliveryByMessage(message.messageId),
      idempotentReplay: false
    };
  }

  listMessages(channelId, actorSessionId, options = {}) {
    return this.listMessagePage(channelId, actorSessionId, options).messages;
  }

  listMessagePage(channelId, actorSessionId, options = {}) {
    const channel = this.#requireChannelAccess(channelId, actorSessionId,"read");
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

  revokeChannel(channelId, actorSessionId, reason, evidence = {}) {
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

  listPendingDeliveries(limit = 100, maxAttempts = Number.MAX_SAFE_INTEGER) {
    return this.store.records.sessionChannel.retryableDeliveries(maxAttempts, this.clock(), boundedLimit(limit)).map(presentDelivery);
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
    const delegatedRecipient = this.resolveDelegatedRecipient?.(envelope);
    const logical = this.#requireActiveLogicalSession(delegatedRecipient ?? envelope.message.recipientSessionId, "recipientSessionId");
    return {
      sessionId: logical.logicalSessionId,
      providerSessionId: logical.legacySessionId,
      routingVersion: Number(logical.routingVersion ?? 0),
      bindingId: logical.activeBinding?.bindingId ?? null
    };
  }

  #insertMessage(channel, input, timestamp) {
    const senderSessionId = requiredText(input.senderSessionId, "senderSessionId");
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
    const senderRoute = this.#requireLogicalSession(senderSessionId, "senderSessionId");
    const senderOperation = this.store.getRunningAgentTaskForSession(senderRoute.legacySessionId);
    const senderSession = this.store.getSession(senderRoute.legacySessionId);
    const senderTurnId = senderOperation?.targetTurnId ?? senderSession?.external?.activeTurnId ?? null;
    this.store.records.sessionChannel.insertMessage({
      messageId,
      channelId: channel.channelId,
      senderSessionId,
      recipientSessionId,
      messageKind: normalizeMessageKind(input.messageKind),
      deliveryIntent: normalizeDeliveryIntent(input.deliveryIntent),
      body: requiredText(input.body, "body"),
      inReplyToMessageId,
      resourceContextJson: JSON.stringify(input.resourceContext ?? {}),
      idempotencyKey: requiredText(input.idempotencyKey, "idempotencyKey"),
      createdAt: timestamp
    });
    this.store.records.sessionChannel.attachSenderOperation(senderOperation?.taskId ?? null, senderTurnId, senderRoute.legacySessionId, senderRoute.activeBinding?.bindingId ?? null, messageId);
    this.store.records.sessionChannel.insertDelivery(deliveryId, messageId, recipientSessionId, timestamp, timestamp);
    if(normalizeDeliveryIntent(input.deliveryIntent)==="acknowledgement") {
      this.store.records.sessionChannel.markDelivered(timestamp, timestamp, deliveryId);
      this.store.records.sessionChannel.markAdopted(timestamp, timestamp, deliveryId);
      if(inReplyToMessageId) this.store.records.sessionChannel.markRead(timestamp, timestamp, channel.channelId, `mailbox:${inReplyToMessageId}`);
    }
    this.store.records.sessionChannel.updateChannelTime(timestamp, channel.channelId);
    return this.#presentMessage(this.store.records.sessionChannel.messageById(messageId));
  }

  #resourceContext(sessionId) {
    const logical = this.#requireLogicalSession(sessionId, "sessionId");
    const session = logical.legacySessionId ? this.store.getSession(logical.legacySessionId) : null;
    return {
      sessionId: logical.logicalSessionId,
      projectId: session?.projectId ?? null,
      taskId: session?.taskId ?? null,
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
    requireAccess({session:{id:actor.logicalSessionId}},action,channel);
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
    const session = logical.legacySessionId ? this.store.getSession(logical.legacySessionId) : null;
    if (!session || session.deletedAt || session.archived || logical.archived || logical.activeBinding?.state !== "active") {
      throw channelError("SESSION_UNAVAILABLE", `Session ${logical.logicalSessionId} is not an active Channel endpoint.`, 409);
    }
    return logical;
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
    && (stored.taskId ?? null) === optionalText(input.taskId)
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
