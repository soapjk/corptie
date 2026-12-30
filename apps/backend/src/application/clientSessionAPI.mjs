import { sessionPermissionRevision, validPermissions } from "../contracts/sessionPermissions.mjs";
import { validAttachmentName } from "./conversationFile.mjs";
import { messageVoiceReferences } from "./voiceClip.mjs";
import { attachmentPin, expectedImagePin } from "./attachmentPin.mjs";
import { DEFAULT_SESSION_HISTORY_WINDOW } from "./sessionHistoryWindow.mjs";
import { publicClientMessage } from "./publicClientMessage.mjs";
import { imageVariant, deliverImageVariant } from "./messageImagePreview.mjs";
import { unifiedSearch } from "../store/unifiedSearch.mjs";
import { projectTaskDeletionNotification } from "./worktreeIntegrationJobService.mjs";
import { createHash } from "node:crypto";
import { ensureReliableMessageSchema, acceptReliableMessage, reliableReceipt, validImages } from "./clientReliableMessages.mjs";
import { ClientImageUploads, imageUploadPolicy } from "./clientImageUploads.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { isDecisionItemType } from "../domain/timelineItemContract.mjs";
import { clientCommandPrincipalKey } from "./clientCommandPrincipal.mjs";
import { validateSessionCommand, sessionCommandNeedsConfirmation } from "../commands/sessionCommandCatalog.mjs";
import { parseSlashCommand } from "../commands/unifiedCommands.mjs";
import { createClientWorkerSession, clientWorkerSessionCreationCatalog } from "./clientTaskCreation.mjs";
import { clientDiscussionOptions, openClientDiscussion } from "./clientProjectDiscussion.mjs";
import { clientChatCreationOptions, createClientChat } from "./clientChatCreation.mjs";
import { clientWorkerSessionManagement, clientWorkerSessionDeletionPlan, clientProjectManagement, clientWorkerSessionCommand, clientProjectCommand, clientProjectCreationOptions, createClientProject } from "./clientEntityCommands.mjs";
import { clientProjectLocalState } from "./clientEntityCommands.mjs";
import { validateInteractionAnswers } from "./interactionInput.mjs";

// Both markers are issued by the gateway after authentication, never by request bodies.
function isSessionOwner(identity) {
  return identity?.desktopOwner === true || identity?.sshWorkspace === true;
}

function sameSessionOwner(identity, fresh) {
  return isSessionOwner(fresh) && fresh.deviceId === identity.deviceId && fresh.serverId === identity.serverId
    && fresh.sshWorkspace === identity.sshWorkspace;
}

// A paired device can change the selected Session's preset. It does not
// acquire workspace ownership or the other owner-only operations.
function canEditPermissions(identity) {
  return isSessionOwner(identity) || identity?.pairedDevice === true;
}

function commandResultKey(kind) {
  if (kind === "create_worker_session") return "workerSessionResult";
  if (kind === "create_task") return "taskResult";
  if (kind === "open_project_discussion") return "discussionResult";
  if (kind.startsWith("inspector:")) return "inspectorResult";
  if (/^(worker_session|project|chat)_/.test(kind) || /^task_(update|archive|restart|delete)$/.test(kind)) return "entityResult";
  return "commandResult";
}

function approvalMetadata(item) {
  try {
    const value = JSON.parse(item.rawMetadataJSON ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function approvalSubmission(item) {
  return approvalMetadata(item).approvalSubmission ?? null;
}

export function approvalRequestIsCurrent(item, bindingId, input, source) {
  if (!item || !isDecisionItemType(item.type)
    || (item.bindingId && bindingId && item.bindingId !== bindingId)) return false;
  if (source?.type === "remote-client" && typeof source.deviceId === "string") {
    return item.status === "dispatching" && approvalSubmission(item)?.optionId === input?.optionId;
  }
  return item.status === "pending";
}

/** v1 text messaging + stop commands. Provider-neutral callbacks, durable at-most-once dispatch. */
import { clientAccountUsage } from "./clientQuotaProjection.mjs";

export class ClientSessionAPI {
  constructor({
    holdLiveInterrupt = null, warmMessageSession = null, liveToolItems = null, fork = null, preparations = null,
    engineSettings = null, settingsReady = () => true, foundationSettings = null, providerSettings = null, managementSettings = null, chatManagement = null, chatCreation = null,
    searchPage = null, withdrawUserMessage = null, manageTurnChanges = null, supportsTurnChanges = () => false, deleteUserMessage = null, cancelQueuedMessage = null, setMessageQueuePaused = null,
    quickMessages = null, /* userMessageNavigation = null, */ messageStore, imageUploads = null,
    store, readWindow, send, stop, actions, resolveSession = id => id,
    readSession = null, composer = null, images = null, audio = null, files = null, schedule = null,
    conversationCommands = null, taskCreation = null, projectDiscussion = null, markRead = null, readiness = null,
    usage = null, cachedAccountUsage = null, accountScope = null, entityCommands = null,
    respondToApproval = null, respondToUserInput = null, respondToSessionChannelRequest = null,
    onReceiptChanged = null, inspector = null, captureActiveMessageBinding = () => null, admitReliableMessage = null
  }) {
    this.fork = fork;
    this.providerSettings = providerSettings;
    this.engineSettings = engineSettings;
    this.settingsReady = settingsReady;
    this.foundationSettings = foundationSettings;
    this.managementSettings = managementSettings;
    this.preparations = preparations;
    this.chatManagement = chatManagement;
    this.chatCreation = chatCreation;
    this.deleteUserMessage = deleteUserMessage;
    this.withdrawUserMessage = withdrawUserMessage;
    this.manageTurnChanges = manageTurnChanges;
    this.supportsTurnChanges = supportsTurnChanges;
    this.cancelQueuedMessageHandler = cancelQueuedMessage;
    this.setMessageQueuePausedHandler = setMessageQueuePaused;
    this.admitReliableMessage = admitReliableMessage;
    this.reliableMessagesInFlight = new Map();
    this.reliableAdmissions = new Map();
    this.nextReceiptCleanupAt = 0;
    this.intentKeys = new Map();
    this.loadingIntentKeys = new Map();
    this.warmMessageSession = warmMessageSession;
    this.liveToolItems = liveToolItems;
    this.holdLiveInterrupt = holdLiveInterrupt;
    this.captureActiveMessageBinding = captureActiveMessageBinding;
    if (!messageStore) throw new TypeError("ClientSessionAPI requires an asynchronous message Store.");
    this.messageStore = messageStore ?? store;
    this._schemaReady = null;
    this.schemaReady.catch(() => {});
    this.imageUploads = imageUploads ?? new ClientImageUploads(messageStore);
    this.quickMessageReader = quickMessages;
//     this.userMessageNavigationReader = userMessageNavigation;
    this.searchPage = searchPage;
    this.inspector = inspector;
    Object.assign(this, { store, readWindow, send, stop, actions, resolveSession, readSession, composer, images, audio, files, schedule, conversationCommands });
    // Optional host projections: Session readiness (desktop ThreadMetaView light) and usage (context / quota).
    this.readiness = readiness;
    this.usageReader = usage;
    this.cachedAccountUsage = cachedAccountUsage;
    this.accountScope = accountScope;
    // Host callback so read receipts publish through the same state-sync path as the desktop route.
    this.markRead = markRead ?? ((sessionId, throughSequence) => store.markSessionMessagesRead(sessionId, throughSequence));
    this.taskCreation = taskCreation;
    this.projectDiscussion = projectDiscussion;
    // Host Project / Task management services (desktop entity routes); absent hosts answer CAPABILITY_UNSUPPORTED.
    this.entityCommands = entityCommands;
    this.respondToApproval = respondToApproval;
    this.respondToUserInput = respondToUserInput;
    this.respondToSessionChannelRequest = respondToSessionChannelRequest;
    this.onReceiptChanged = onReceiptChanged;
    this.inFlight = new Set();
    this.approvalsInFlight = new Set();
    this.userInputInFlight = new Set();
    this.collaborationConfirmationsInFlight = new Set();
  }

  get schemaReady() {
    if (!this._schemaReady) {
      const pending = ensureReliableMessageSchema(this.messageStore);
      this._schemaReady = pending;
      // A later request may retry this idempotent schema preparation. Never
      // replay the failed request's business command or Provider effect.
      pending.catch(() => { if (this._schemaReady === pending) this._schemaReady = null; });
    }
    return this._schemaReady;
  }

  async prepareMessageIntents(deviceId) {
    if (!this.messageStore?.readClientIntentKeys || this.intentKeys.has(deviceId)) return;
    let load = this.loadingIntentKeys.get(deviceId);
    if (!load) {
      load = this.schemaReady.then(() => this.messageStore.readClientIntentKeys(deviceId))
        .then(keys => this.intentKeys.set(deviceId, new Set(keys)))
        .finally(() => this.loadingIntentKeys.delete(deviceId));
      this.loadingIntentKeys.set(deviceId, load);
    }
    await load;
  }

  async session(id, options) {
    if (this.readSession) {
      const data = await this.readSession(id, options);
      if (!data?.session || data.session.archived || data.session.deleting || data.logical?.deleting) throw deviceError("SESSION_NOT_AVAILABLE", 404);
      return { sessionId: data.sessionId, session: data.session, logicalSessionId: data.logical?.logicalSessionId,
        roleName: data.roleName,
        routingVersion: data.logical?.routingVersion ?? data.session.external?.routingVersion };
    }
    const sessionId = await this.resolveSession(id);
    const session = sessionId ? await this.store.getSession(sessionId) : null;
    if (!session || session.archived === true || session.deleting) throw deviceError("SESSION_NOT_AVAILABLE", 404);
    return { sessionId, session };
  }

  async ownerOperation(identity, id, resource, action, input, authenticate) {
    if (!isSessionOwner(identity)) throw deviceError("CAPABILITY_UNSUPPORTED", 403);
    if (!resource || resource.length > 512 || /[\/\\\x00-\x1f]/.test(resource)) throw deviceError("INVALID_RESOURCE_ID", 400);
    const { sessionId, logicalSessionId, routingVersion, session } = await this.session(id);
    const authorize = () => {
      if (!sameSessionOwner(identity, authenticate())) throw deviceError("DEVICE_AUTH_CHANGED", 403);
    };
    if (action === "withdrawn") {
      const item = await this.store.getSessionItem(sessionId, resource);
      authorize();
      if (item?.type !== "userMessage" || !item.withdrawnMessage) throw deviceError("MESSAGE_NOT_WITHDRAWN", 404);
      const { text, images } = item.withdrawnMessage;
      return { schemaVersion: 1, messageId: resource, text,
        images: (images ?? []).map(({ managedPath, referenceId, artifactId, version, contentHash, pixelWidth, pixelHeight }) =>
          ({ managedPath, referenceId, artifactId, version, contentHash, pixelWidth, pixelHeight })) };
    }
    authorize();
    if (action === "withdraw" && this.withdrawUserMessage) return this.withdrawUserMessage(sessionId, resource);
    const compare=action==="compare-reviewed";
    const localCompare=identity.desktopOwner===true && !identity.sshWorkspace && !identity.pairedDevice && !identity.cloudWorkspace;
    if (compare && !localCompare) throw deviceError("LOCAL_USER_REQUIRED",403);
    if (compare && (!input || !["vscode","beyond-compare"].includes(input.tool) || input.confirmed!==true ||
        !Number.isSafeInteger(input.fileIndex) || input.fileIndex<0 || input.fileIndex>=200))
      throw deviceError("INVALID_INPUT",400);
    const inline = action === "preview" || action === "undo-reviewed" || compare;
    const undo = action === "undo-reviewed";
    if (!this.manageTurnChanges || (inline ? !this.supportsTurnChanges(session.external?.provider) : !["review", "undo"].includes(action)))
      throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (!input || Object.keys(input).length !== (compare ? 5 : undo ? 2 : 1) || !Number.isSafeInteger(input.expectedRoutingVersion)
        || input.expectedRoutingVersion !== routingVersion || !logicalSessionId) throw deviceError("STALE_SESSION_ROUTE", 409);
    if ((undo || compare) && (typeof input.expectedChangeRevision !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedChangeRevision)))
      throw deviceError("INVALID_CHANGE_REVISION", 400);
    const result = await this.manageTurnChanges(sessionId, resource, inline ? (undo ? "undo" : "review") : action,
      { source: "device", expectedLogicalSessionId: logicalSessionId, expectedRoutingVersion: routingVersion,
        ...(inline && { inline: true, authorize }), ...((undo || compare) && { expectedChangeRevision: input.expectedChangeRevision }),
        ...(compare && { localComparison:{tool:input.tool,fileIndex:input.fileIndex} }) });
    authorize();
    if (result?.ok !== true) throw deviceError("TURN_CHANGES_FAILED", 409);
    if (compare) {
      if (result.tool!==input.tool) throw deviceError("TURN_CHANGES_FAILED",409);
      return {schemaVersion:1,turnId:resource,action,tool:result.tool,fileIndex:input.fileIndex};
    }
    if (inline && !undo) {
      if (!result.preview) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
      const { changeRevision, paths, diff, truncated, historical } = result.preview;
      return { schemaVersion: 1, turnId: resource, action, changeRevision, paths, diff, truncated, historical,
        undoAvailable:result.preview.undoAvailable===true,
        ...(localCompare && result.preview.comparisonAvailable===true && {comparisonAvailable:true}) };
    }
    return { schemaVersion: 1, turnId: resource, action, tool: result.tool ?? null };
  }

  async messageQueue(identity, id, after) {
    const { sessionId } = await this.session(id);
    if (!this.messageStore.readMessageQueue) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (after != null && (typeof after !== "string" || !after.trim() || after.length > 512))
      throw deviceError("INVALID_TASK_ID", 400);
    return this.messageStore.readMessageQueue(sessionId, after);
  }

  async setMessageQueuePaused(identity, id, input, revalidate) {
    const { sessionId } = await this.session(id);
    if (!this.setMessageQueuePausedHandler) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (typeof input?.paused !== "boolean" || !Number.isSafeInteger(input.generation) || input.generation < 0)
      throw deviceError("INVALID_REQUEST", 400);
    revalidate?.();
    const state = await this.setMessageQueuePausedHandler(sessionId, input.paused, input.generation);
    if (state.paused !== input.paused) throw deviceError("MESSAGE_QUEUE_CHANGED", 409);
    return state;
  }

  async cancelQueuedMessage(identity, id, input, revalidate) {
    const { sessionId } = await this.session(id);
    if (!this.cancelQueuedMessageHandler) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (typeof input?.operationId !== "string" || !input.operationId.trim() || input.operationId.length > 512) {
      throw deviceError("INVALID_TASK_ID", 400);
    }
    try {
      revalidate?.();
      await this.cancelQueuedMessageHandler(sessionId, input.operationId, input.action === "end-receipt-wait");
    } catch (error) {
      if (error?.code === "SESSION_BUSY") throw deviceError("MESSAGE_NOT_QUEUED", 409);
      throw error;
    }
    return { schemaVersion: 1, status: input.action === "end-receipt-wait" ? "wait-ended" : "cancelled" };
  }

  async deleteMessage(identity, id, messageId) {
    const { sessionId } = await this.session(id);
    if (!this.deleteUserMessage) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    return this.deleteUserMessage(sessionId, messageId);
  }

  async createWorkerSession(identity, sourceSessionId, input, revalidateIdentity = null) {
    await this.schemaReady;
    return createClientWorkerSession(this, identity, sourceSessionId, input, revalidateIdentity);
  }
  projectWorkerSessionOptions(identity, projectId, query) {
    return clientWorkerSessionCreationCatalog(this, identity, null, query, projectId);
  }
  async createProjectWorkerSession(identity, projectId, input, revalidateIdentity) {
    await this.schemaReady;
    return createClientWorkerSession(this, identity, null, input, revalidateIdentity, projectId);
  }
  discussionOptions(identity, projectId) { return clientDiscussionOptions(this, identity, projectId); }
  async openDiscussion(identity, projectId, input, revalidateIdentity = null) {
    await this.schemaReady;
    return openClientDiscussion(this, identity, projectId, input, revalidateIdentity);
  }
  workerSessionManagement(identity, workerSessionId) { return clientWorkerSessionManagement(this, identity, workerSessionId); }
  async workerSessionDeletionNotification(_identity, operationId) {
    if (typeof operationId !== "string" || !operationId || operationId.length > 512) throw deviceError("INVALID_OPERATION_ID", 400);
    const operation = await this.store.getWorkerSessionDeletionOperation(operationId);
    if (!operation) throw deviceError("TASK_DELETE_OPERATION_NOT_FOUND", 404);
    return { notification: projectTaskDeletionNotification(operation) };
  }
  workerSessionDeletionPlan(identity, workerSessionId) { return clientWorkerSessionDeletionPlan(this, identity, workerSessionId); }
  projectManagement(identity, projectId) { return clientProjectManagement(this, identity, projectId); }
  projectLocalState(identity, projectId) { return clientProjectLocalState(this, identity, projectId); }
  async manageChat(id, action, input, authenticate) {
    if (!this.chatManagement) throw deviceError("CAPABILITY_UNSUPPORTED", 403);
    const { session, sessionId } = await this.readSession(id) ?? {};
    if (!session || session.sessionKind !== "assistantChat" || session.projectId || session.workerSessionId
        || session.sessionPurpose !== "ordinary") throw deviceError("CHAT_NOT_FOUND", 404);
    authenticate();
    if (action === "rename" && Object.keys(input).length === 1 && typeof input.title === "string"
        && input.title.trim() && input.title.length <= 512) {
      await this.chatManagement.rename(sessionId, input.title);
    } else if (action === "delete" && Object.keys(input).length === 1 && input.confirmed === true) {
      await this.chatManagement.delete(sessionId);
    } else throw deviceError("INVALID_CHAT_COMMAND", 400);
    return { schemaVersion: 1 };
  }
  chatCreationOptions() { return clientChatCreationOptions(this); }
  async createChat(identity, input, revalidateIdentity = null) {
    await this.schemaReady;
    return createClientChat(this, identity, input, revalidateIdentity);
  }
  projectCreationOptions(identity) { return clientProjectCreationOptions(this, identity); }
  async createProject(identity, input, revalidateIdentity = null) {
    await this.schemaReady;
    return createClientProject(this, identity, input, revalidateIdentity);
  }
  async workerSessionCommand(identity, workerSessionId, command, input, revalidateIdentity = null) {
    await this.schemaReady;
    return clientWorkerSessionCommand(this, identity, workerSessionId, command, input, revalidateIdentity);
  }
  async projectCommand(identity, projectId, command, input, revalidateIdentity = null) {
    await this.schemaReady;
    return clientProjectCommand(this, identity, projectId, command, input, revalidateIdentity);
  }
  workerSessionCreationOptions(identity, sourceSessionId, query) {
    return clientWorkerSessionCreationCatalog(this, identity, sourceSessionId, query);
  }

  search(_identity, query) { return this.searchPage ? this.searchPage(query) : unifiedSearch(this.store, query); }

  async workspaceHistory(identity, id, query, authenticate) {
    if (!isSessionOwner(identity)) throw deviceError("CAPABILITY_UNAVAILABLE",403);
    const {sessionId,logicalSessionId} = await this.session(id);
    if (!logicalSessionId || typeof this.store.readClientBindingSnapshot!=="function" ||
        typeof this.store.readClientSessionWorkspaceInventory!=="function") throw deviceError("CAPABILITY_UNSUPPORTED",409);
    if ([...query].some(([k,v])=>!["binding","before"].includes(k) || query.getAll(k).length!==1 ||
        !v || v.length>512 || /[\\/\x00-\x1f]/.test(v))) throw deviceError("INVALID_QUERY",400);
    const bindingId = query.get("binding");
    const before = query.get("before");
    const authorize = () => {
      if (!sameSessionOwner(identity,authenticate())) throw deviceError("DEVICE_AUTH_CHANGED",403);
    };
    const header = {schemaVersion:1,logicalSessionId,readOnly:true};
    if (!bindingId) {
      const data = await this.store.readClientSessionWorkspaceInventory(logicalSessionId);
      authorize();
      if (data?.logicalSession?.logicalSessionId!==logicalSessionId || data.logicalSession.legacySessionId!==sessionId)
        throw deviceError("SESSION_NOT_AVAILABLE",404);
      const rows = data.history.filter(row=>row.readOnly===true && row.state!=="active" &&
        row.bindingId!==data.logicalSession.activeBinding?.bindingId);
      const end = before ? rows.findIndex(row=>row.bindingId===before) : rows.length;
      if (end<0) throw deviceError("ANCHOR_NOT_FOUND",409);
      const history = rows.slice(Math.max(0,end-40),end).reverse().map(({bindingId,providerId,branchName,availability,createdAt})=>
        ({bindingId,providerId,branchName,availability,createdAt}));
      return {...header,history,nextBefore:end>40 ? history.at(-1).bindingId : null};
    }
    const data = await this.store.readClientBindingSnapshot(sessionId,logicalSessionId,bindingId,{before});
    authorize();
    if (data?.bindingId!==bindingId) throw deviceError("SESSION_BINDING_NOT_FOUND",404);
    const rows = data.items.slice(-40).map(publicClientMessage);
    let bytes=0, start=rows.length;
    while (start>0) {
      const size=Buffer.byteLength(JSON.stringify(rows[start-1]))+1;
      if (start<rows.length && bytes+size>128*1024) break;
      bytes+=size;
      start--;
    }
    const items=rows.slice(start);
    return {...header,bindingId,items,nextBefore:data.items.length>items.length ? items[0].id : null};
  }

  async messages(identity, sessionId, query) {
    sessionId = (await this.session(sessionId)).sessionId;
    if ([...query.keys()].some(k => !["limit", "before", "around"].includes(k))
        || query.getAll("limit").length > 1 || query.getAll("before").length > 1 || query.getAll("around").length > 1
        || query.has("around") && query.has("before")) throw deviceError("INVALID_QUERY", 400);
    const rawLimit = query.get("limit") ?? "40";
    if (!/^[1-9]$|^[1-4][0-9]$|^50$/.test(rawLimit)) throw deviceError("INVALID_LIMIT", 400);
    const limit = Number(rawLimit), around = query.get("around"), anchor = around ?? query.get("before");
    if (anchor != null && (!anchor || anchor.length > 1024)) throw deviceError("INVALID_ANCHOR", 400);
    return this.messageWindow(sessionId, { limit, anchor, around: around !== null });
  }

//   async userMessageNavigation(identity, sessionId, query) {
//     const resolved = await this.session(sessionId);
//     if (!this.userMessageNavigationReader) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
//     if ([...query.keys()].some(key => !["cursor", "direction"].includes(key))
//       || query.getAll("cursor").length > 1 || query.getAll("direction").length > 1) throw deviceError("INVALID_QUERY", 400);
//     return this.userMessageNavigationReader({ sessionId: resolved.sessionId,
//       cursor: query.get("cursor"), direction: query.get("direction") ?? "older" });
//   }

  async quickMessages(identity, sessionId) {
    const resolved = await this.session(sessionId);
    if (!this.quickMessageReader) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    const result = await this.quickMessageReader(resolved.sessionId);
    if (result.preparationStatus === "building") throw deviceError("QUICK_MESSAGE_STATISTICS_PREPARING", 503);
    return result;
  }

  async messageWindow(sessionId, { limit, anchor = null, around = false }) {
    const window = await this.readWindow(sessionId, { anchorKind: "item", anchorId: anchor,
      before: around ? 15 : limit, after: around ? 15 : 0, limit: around ? 31 : limit + (anchor ? 1 : 0) });
    if (anchor && (window.anchor?.status === "missing" || !window.items.some(item => item.id === anchor))) throw deviceError("ANCHOR_NOT_FOUND", 409);
    // The shared timeline window may include newer rows even for after=0.
    // v1 history pagination is strictly before the anchor, never a mixed window.
    const candidates = anchor && !around ? window.items.slice(0, window.items.findIndex(item => item.id === anchor)) : window.items;
    const projected = (around ? candidates : candidates.slice(-limit)).map(publicClientMessage);
    // Bound normal history pages by bytes as well as rows. Keep an oversized
    // individual item intact (the existing 8MiB safety limit still applies),
    // rather than silently truncating its text or structured presentation.
    let bytes = 1024, start = projected.length;
    while (start > 0) {
      const nextBytes = Buffer.byteLength(JSON.stringify(projected[start - 1])) + 1;
      if (!around && start < projected.length && bytes + nextBytes > 128 * 1024) break;
      bytes += nextBytes;
      start -= 1;
    }
    const items = projected.slice(start);
    const hasEarlier = window.hasEarlier === true || start > 0;
    const returnedIDs = new Set(items.map((item) => item.id));
    const authoritativeItemIds = window.authoritativeItemIds?.filter((id) => returnedIDs.has(id));
    const supplementalItemIds = window.supplementalItemIds?.filter((id) => returnedIDs.has(id));
    const authoritativeBefore = authoritativeItemIds?.[0] ?? items[0]?.id ?? null;
    const result = {
      schemaVersion: authoritativeItemIds ? 2 : 1,
      sessionId,
      revision: window.revision,
      items,
      ...(authoritativeItemIds ? { authoritativeItemIds, supplementalItemIds: supplementalItemIds ?? [] } : {}),
      hasEarlier,
      nextBefore: hasEarlier ? authoritativeBefore : null
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw deviceError("MESSAGE_WINDOW_TOO_LARGE", 413);
    return result;
  }

  async realtimeTimeline(identity, id, after = null, { includeDetail = true, coalesce = false } = {}) {
    const { sessionId } = await this.session(id);
    // Resident timelines carry durable usage even when they are not selected.
    // Never call a Provider for every streamed message or background bootstrap.
    let usage = null;
    try { usage = await this.usage(identity, sessionId, { cached: true }); } catch {}
    const localRevision = Number(after);
    if (Number.isSafeInteger(localRevision) && localRevision > 0) {
      const envelope = await this.store.sessionTimelineChangesAfter(sessionId, localRevision, 200);
      if (!envelope.snapshotRequired) {
        const lastChanges = new Map(envelope.changes.map((change, index) => [change.itemId, index]));
        return {
          schemaVersion: 2,
          kind: "delta",
          sessionId,
          ...envelope,
          usage,
          changes: envelope.changes.map((change, index) => coalesce && lastChanges.get(change.itemId) !== index
            ? { revision: change.revision, itemId: change.itemId, operation: "noop", item: null }
            : { ...change, item: change.item ? publicClientMessage(change.item) : null })
        };
      }
    }
    const messages = await this.messageWindow(sessionId, { limit: DEFAULT_SESSION_HISTORY_WINDOW });
    const capabilities = await this.capabilities(identity, sessionId);
    let composer = null;
    if (includeDetail) {
      try { usage = await this.usage(identity, sessionId); } catch {}
      try { composer = await this.configuration(identity, sessionId); } catch {}
    }
    return { schemaVersion: 2, kind: "snapshot", sessionId,
      revision: messages.revision ?? await this.store.sessionTimelineRevision(sessionId),
      messages, capabilities, usage, composer };
  }

  async approval(identity, id, input, revalidateIdentity = null) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["itemId", "optionId"].includes(key))
      || typeof input.itemId !== "string" || !input.itemId || input.itemId.length > 300
      || typeof input.optionId !== "string" || !input.optionId || input.optionId.length > 200) {
      throw deviceError("INVALID_APPROVAL", 400);
    }
    const { sessionId } = await this.session(id);
    const item = await this.store.getSessionItem(sessionId, input.itemId);
    if (!item || !isDecisionItemType(item.type)) {
      throw deviceError("APPROVAL_NOT_PENDING", 409);
    }
    const previousSubmission = approvalSubmission(item);
    if (item.status === "submitted" && previousSubmission?.optionId === input.optionId) {
      return { schemaVersion: 1, sessionId, itemId: item.id, status: "submitted" };
    }
    const hostDiscardRetry = item.id.startsWith("child-discard:") && previousSubmission?.optionId === input.optionId;
    if (item.status === "dispatching" && !hostDiscardRetry) throw deviceError("APPROVAL_IN_PROGRESS", 409);
    if (item.status === "awaiting_confirmation" && !hostDiscardRetry) {
      throw deviceError("APPROVAL_OUTCOME_UNCERTAIN", 409);
    }
    if (item.status !== "pending" && !hostDiscardRetry) throw deviceError("APPROVAL_NOT_PENDING", 409);
    const option = item.options?.find(candidate => candidate.id === input.optionId);
    if (!option) throw deviceError("INVALID_APPROVAL_OPTION", 400);
    if (!this.respondToApproval) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (revalidateIdentity) {
      const current = revalidateIdentity();
      if (current.deviceId !== identity.deviceId || current.serverId !== identity.serverId) throw deviceError("INVALID_CREDENTIAL", 401);
    }
    const key = `${sessionId}:${item.id}`;
    if (this.approvalsInFlight.has(key)) throw deviceError("APPROVAL_IN_PROGRESS", 409);
    this.approvalsInFlight.add(key);
    const metadata = approvalMetadata(item);
    const submissionMetadata = JSON.stringify({ ...metadata, approvalSubmission: { optionId: option.id } });
    let dispatching;
    try {
      dispatching = await this.messageStore.transitionClientInteraction(sessionId, item, {
        ...item, status: "dispatching", rawMetadataJSON: submissionMetadata
      });
      if (!dispatching) throw deviceError("APPROVAL_NOT_PENDING", 409);
      await this.respondToApproval(sessionId, {
        itemId: item.id, choiceId: item.id, optionId: option.id,
        approved: option.role === "approve" || option.role === "approve_always"
      }, identity.desktopOwner && item.id.startsWith("child-discard:")
        ? { type: "desktop" } : { type: "remote-client", deviceId: identity.deviceId });
      const current = dispatching && await this.store.getSessionItem(sessionId, item.id);
      if (current?.status === "dispatching" && approvalSubmission(current)?.optionId === option.id) {
        await this.messageStore.transitionClientInteraction(sessionId, current, { ...current, status: "submitted" });
      }
    } catch (error) {
      const current = dispatching && await this.store.getSessionItem(sessionId, item.id);
      if (current?.status === "dispatching" && approvalSubmission(current)?.optionId === option.id) {
        await this.messageStore.transitionClientInteraction(sessionId, current, {
          ...current, status: error?.code === "APPROVAL_NOT_PENDING" ? "expired" : "awaiting_confirmation"
        });
      }
      throw error;
    } finally { this.approvalsInFlight.delete(key); }
    return { schemaVersion: 1, sessionId, itemId: item.id, status: "submitted" };
  }

  async userInput(identity, id, input, revalidateIdentity = null) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => !["itemId", "answers", "action"].includes(key))
      || typeof input.itemId !== "string" || !input.itemId || input.itemId.length > 300) {
      throw deviceError("INVALID_USER_INPUT", 400);
    }
    const { sessionId } = await this.session(id);
    const item = await this.store.getSessionItem(sessionId, input.itemId);
    if (!item || item.type !== "userInput") throw deviceError("USER_INPUT_NOT_PENDING", 409);
    if (item.status === "submitted") {
      return { schemaVersion: 1, sessionId, itemId: item.id, status: "submitted" };
    }
    if (["dispatching", "awaiting_confirmation"].includes(item.status)) {
      throw deviceError("USER_INPUT_OUTCOME_UNCERTAIN", 409);
    }
    if (item.status !== "pending") throw deviceError("USER_INPUT_NOT_PENDING", 409);
    if ((input.action != null && !["submit", "cancel"].includes(input.action))
      || (input.action === "cancel" ? item.userInput?.canCancel !== true : !validateInteractionAnswers(item.userInput, input.answers))) {
      throw deviceError("INVALID_USER_INPUT_ANSWER", 400);
    }
    if (!this.respondToUserInput) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (revalidateIdentity) {
      const current = revalidateIdentity();
      if (current.deviceId !== identity.deviceId || current.serverId !== identity.serverId) throw deviceError("INVALID_CREDENTIAL", 401);
    }
    const key = `${sessionId}:${item.id}`;
    if (this.userInputInFlight.has(key)) throw deviceError("USER_INPUT_IN_PROGRESS", 409);
    this.userInputInFlight.add(key);
    let dispatching;
    try {
      dispatching = await this.messageStore.transitionClientInteraction(sessionId, item, { ...item, status: "dispatching" });
      if (!dispatching) throw deviceError("USER_INPUT_NOT_PENDING", 409);
      await this.respondToUserInput(sessionId, {
        itemId: item.id, answers: input.answers, ...(input.action ? { action: input.action } : {})
      }, { type: "remote-client", deviceId: identity.deviceId });
      const current = dispatching && await this.store.getSessionItem(sessionId, item.id);
      if (current?.status === "dispatching") {
        await this.messageStore.transitionClientInteraction(sessionId, current, {
          id: current.id,
          status: input.action === "cancel" ? "cancelled" : "submitted"
        }, input.action === "cancel" ? undefined : input.answers);
      }
    } catch (error) {
      const current = dispatching && await this.store.getSessionItem(sessionId, item.id);
      if (current?.status === "dispatching") {
        await this.messageStore.transitionClientInteraction(sessionId, current, {
          ...current, status: error?.code === "INVALID_USER_INPUT_ANSWER" ? "pending" : error?.code === "USER_INPUT_NOT_PENDING" ? "expired" : "awaiting_confirmation"
        });
      }
      throw error;
    } finally { this.userInputInFlight.delete(key); }
    return { schemaVersion: 1, sessionId, itemId: item.id, status: input.action === "cancel" ? "cancelled" : "submitted" };
  }

  async collaborationConfirmation(identity, id, input, revalidateIdentity = null) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["itemId", "decision"].includes(key))
      || typeof input.itemId !== "string" || !input.itemId || input.itemId.length > 300
      || !["confirm", "reject"].includes(input.decision)) {
      throw deviceError("INVALID_COLLABORATION_CONFIRMATION", 400);
    }
    const { sessionId } = await this.session(id);
    const item = await this.store.getSessionItem(sessionId, input.itemId);
    if (!item || (item.type !== "collaborationConfirmation"
      && item.presentationRole !== "collaboration_confirmation")) {
      throw deviceError("COLLABORATION_CONFIRMATION_NOT_PENDING", 409);
    }
    const existingStatus = item.collaborationConfirmationStatus ?? item.status;
    if (["confirmed", "rejected"].includes(existingStatus)) {
      return { schemaVersion: 1, sessionId, itemId: item.id, status: existingStatus };
    }
    if (existingStatus !== "pending" || typeof item.collaborationConfirmationId !== "string"
      || !item.collaborationConfirmationId) {
      throw deviceError("COLLABORATION_CONFIRMATION_NOT_PENDING", 409);
    }
    const responder = item.collaborationAuthorizationKind === "session_channel"
      ? this.respondToSessionChannelRequest : null;
    if (!responder) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (revalidateIdentity) {
      const current = revalidateIdentity();
      if (current.deviceId !== identity.deviceId) throw deviceError("INVALID_CREDENTIAL", 401);
    }
    const key = `${sessionId}:${item.collaborationConfirmationId}`;
    if (this.collaborationConfirmationsInFlight.has(key)) {
      throw deviceError("COLLABORATION_CONFIRMATION_IN_PROGRESS", 409);
    }
    this.collaborationConfirmationsInFlight.add(key);
    try {
      const result = await responder(item.collaborationConfirmationId, input.decision === "confirm",
        { type: "remote-client", deviceId: identity.deviceId, sessionId });
      const status = result?.status ?? (input.decision === "confirm" ? "confirmed" : "rejected");
      return { schemaVersion: 1, sessionId, itemId: item.id, status };
    } finally {
      this.collaborationConfirmationsInFlight.delete(key);
    }
  }

  async voice(identity, id, query) {
    const { sessionId } = await this.session(id);
    const itemId = query.get("itemId");
    const absent = () => deviceError("AUDIO_NOT_AVAILABLE", 404);
    const index = query.get("index") ?? "0";
    if (!itemId?.trim() || itemId.length > 1024 || !/^[0-7]$/.test(index)
        || [...query.keys()].length !== (query.has("index") ? 2 : 1) || !this.audio?.read) throw absent();
    const resolve = async () => {
      const item = await this.store.getSessionItem(sessionId, itemId, false);
      const clip = item?.id === itemId && messageVoiceReferences(item)?.[Number(index)];
      if (!clip) throw absent();
      return clip;
    };
    const clip = await resolve();
    let data;
    try { data = await this.audio.read(sessionId, clip); }
    catch { throw absent(); }
    // Withdrawal or deletion may have raced the asynchronous file read.
    if ((await resolve()).sha256 !== clip.sha256) throw absent();
    return data;
  }

  /** Bytes of one managed attachment of this Session. Same ownership check as the desktop image route. */
  async resource(identity, id, query) {
    const { sessionId } = await this.session(id);
    if ([...query.keys()].some(key => !["itemId", "path", "variant"].includes(key))
      || query.getAll("itemId").length !== 1 || query.getAll("path").length !== 1
      || !this.images?.readResource) throw deviceError("RESOURCE_NOT_AVAILABLE", 404);
    try {
      return await deliverImageVariant(imageVariant(query), () => this.images.readResource(sessionId, query.get("itemId"), query.get("path")));
    } catch { throw deviceError("RESOURCE_NOT_AVAILABLE", 404); }
  }

  async image(identity, id, query) {
    const { sessionId } = await this.session(id);
    if ([...query.keys()].some(k => !["path", "variant", "referenceId", "artifactId", "version", "contentHash"].includes(k)) || query.getAll("path").length !== 1) throw deviceError("INVALID_QUERY", 400);
    const managedPath = query.get("path");
    if (!managedPath || managedPath.length > 1024 || !this.images?.read) throw deviceError("IMAGE_NOT_AVAILABLE", 404);
    let image;
    try { image = await deliverImageVariant(imageVariant(query), () => this.images.read(sessionId, managedPath, expectedImagePin(query))); }
    catch (error) {
      // Foreign paths read as absent: the device must not learn which paths exist on the host.
      if ([403, 404].includes(error?.statusCode) || error?.code === "CHAT_IMAGE_FORBIDDEN" || error?.code === "CHAT_IMAGE_MISSING") throw deviceError("IMAGE_NOT_AVAILABLE", 404);
      if (error?.code === "CHAT_IMAGE_FORMAT_UNSUPPORTED") throw deviceError("IMAGE_NOT_AVAILABLE", 415);
      throw error;
    }
    return { data: image.data, contentType: image.mimeType, byteLength: image.byteLength };
  }

  /** Acknowledge agent messages through an exact cursor the device rendered; never "everything". */
  async readReceipt(identity, id, input) {
    const { sessionId } = await this.session(id);
    const through = input?.throughSequence;
    if (!Number.isSafeInteger(through) || through < 0 || Object.keys(input).some(key => key !== "throughSequence")) {
      throw deviceError("INVALID_READ_SEQUENCE", 400);
    }
    let receipt;
    try { receipt = await this.markRead(sessionId, through); }
    catch (error) {
      if (error?.code === "INVALID_READ_SEQUENCE") throw deviceError("INVALID_READ_SEQUENCE", 409);
      if (error?.code === "SESSION_NOT_FOUND") throw deviceError("SESSION_NOT_AVAILABLE", 404);
      throw error;
    }
    return { schemaVersion: 1, sessionId,
      lastAgentMessageSequence: Number(receipt?.lastAgentMessageSequence ?? 0),
      lastReadMessageSequence: Number(receipt?.lastReadMessageSequence ?? 0) };
  }

  async capabilities(identity, sessionId, { workspace = false, ownerWrites = false } = {}) {
    const includeWorkspace = workspace && isSessionOwner(identity) && Boolean(this.composer?.providers);
    const resolved = await this.session(sessionId, includeWorkspace ? { includeRoleName: true } : undefined);
    sessionId = resolved.sessionId;
    const readiness = this.readiness ? await this.readiness(resolved.session) : null;
    const actions = readiness?.actions ?? await this.actions(resolved.session);
    const sendImages = Boolean(await this.images?.available(resolved.session));
    const sendAudio = Boolean(this.admitReliableMessage && await this.audio?.available(resolved.session));
    const sendFiles = Boolean(this.admitReliableMessage && this.files?.import);
    const notReadyReason = readiness?.notReadyReason && typeof readiness.notReadyReason === "object"
      ? { code: String(readiness.notReadyReason.code ?? "SESSION_NOT_READY"),
        message: String(readiness.notReadyReason.message ?? ""),
        retryable: typeof readiness.notReadyReason.retryable === "boolean" ? readiness.notReadyReason.retryable : null }
      : null;
    return { schemaVersion: 1, sessionId,
      ...(includeWorkspace && { workspace: this.workspaceConfiguration(resolved, actions) }),
      routingVersion: resolved.routingVersion ?? null,
      ...(ownerWrites && canEditPermissions(identity) && resolved.logicalSessionId && Number.isSafeInteger(resolved.routingVersion)
        && !resolved.session.shadowOwnerSessionId && !["coordinationShadow", "temporaryProcessing"].includes(resolved.session.sessionPurpose)
        && this.composer?.writable && this.composer.updatePermissions && resolved.session.external?.provider
        && this.composer.supportsPermissions?.(resolved.session.external.provider) && {
          permissionControl: { mode: isSessionOwner(identity) ? "custom" : "preset",
            revision: sessionPermissionRevision(resolved.session) }
        }),
      sandbox: resolved.session.external?.sandbox ?? null,
      approvalPolicy: resolved.session.external?.approvalPolicy ?? null,
      providerId: resolved.session.external?.provider ?? null,
      logicalSessionId: resolved.logicalSessionId ?? resolved.session.logicalSessionId ?? resolved.session.external?.logicalSessionId ?? null,
      preparation: Boolean(this.preparations),
      readiness: readiness?.readiness === "ready" ? "ready" : readiness?.readiness === "not_ready" ? "not_ready" : null,
      notReadyReason: readiness?.readiness === "not_ready" ? notReadyReason : null,
      executionWait: readiness?.executionWait ? {
        reason: readiness.executionWait.reason, jobId: readiness.executionWait.jobId,
        worktreeId: readiness.executionWait.worktreeId, message: readiness.executionWait.message
      } : null,
      composer: Boolean(this.composer),
      modelCatalogScope: this.composer?.scope?.(resolved.session.external?.provider) ?? null,
      fork: this.fork ? actions.fork ?? { available: false } : { available: false },
      switchModel: actions.switchModel ?? { available: false },
      switchReasoning: actions.switchReasoning ?? { available: false },
      switchServiceTier: actions.switchServiceTier ?? { available: false, reason: "CAPABILITY_UNSUPPORTED" },
      cancelQueuedMessage: Boolean(this.cancelQueuedMessageHandler),
      messageQueue: Boolean(this.setMessageQueuePausedHandler && this.cancelQueuedMessageHandler),
      deleteUnreceivedMessage: Boolean(this.deleteUserMessage),
      ...(isSessionOwner(identity) && resolved.logicalSessionId && this.store.readClientBindingSnapshot &&
        this.store.readClientSessionWorkspaceInventory && { workspaceHistory:true }),
      ...(ownerWrites && isSessionOwner(identity) && {
        withdrawUnreceivedMessage: Boolean(this.withdrawUserMessage),
        inlineTurnChanges: Boolean(resolved.logicalSessionId && Number.isSafeInteger(resolved.routingVersion)
          && this.manageTurnChanges && this.supportsTurnChanges(resolved.session.external?.provider))
      }),
      sendImages: sendImages,
      sendAudio,
      sendFiles,
      imageUploads: this.admitReliableMessage && (sendImages || sendAudio || sendFiles) ? imageUploadPolicy : null,
      sendMentions: true,
      reliableMessages: this.admitReliableMessage ? { version: 1, maximumAgeSeconds: 604800, messageIdentityVersion: 2 } : null,
      scheduleMessage: Boolean(this.schedule),
      createWorkerSession: { available: Boolean(this.taskCreation) && Boolean(resolved.session.projectId),
        reason: !this.taskCreation ? "CAPABILITY_UNSUPPORTED" : !resolved.session.projectId ? "PROJECT_REQUIRED" : null },
      sessionStartupRecovery: { available: Boolean(this.taskCreation?.startup) && Boolean(resolved.session.projectId),
        reason: !this.taskCreation?.startup ? "CAPABILITY_UNSUPPORTED" : !resolved.session.projectId ? "PROJECT_REQUIRED" : null },
      collaborationConfirmation: {
        available: Boolean(this.respondToSessionChannelRequest),
        reason: this.respondToSessionChannelRequest
          ? null : "CAPABILITY_UNSUPPORTED"
      },
      currentModel: resolved.session.external?.currentModel ?? null,
      currentReasoningLevel: resolved.session.external?.currentReasoningLevel ?? null,
      currentServiceTier: resolved.session.external?.currentServiceTier ?? null,
      readMessages: true,
      send: { available: actions.send?.available === true, reason: actions.send?.reason ?? null },
      stop: { available: actions.interrupt?.available === true, reason: actions.interrupt?.reason ?? null } };
  }

  workspaceConfiguration({ session, roleName, routingVersion, logicalSessionId }, actions) {
    const bound = logicalSessionId && Number.isSafeInteger(routingVersion);
    const unavailable = { available: false, reason: "CAPABILITY_UNSUPPORTED" };
    const worker = bound && session.sessionKind === "worker" && session.sessionPurpose !== "coordinationShadow"
      && !session.shadowOwnerSessionId && typeof session.superAgentEnabled === "boolean"
      && Number.isSafeInteger(session.superAgentRevision);
    return {
      providers: this.composer.providers().map(({ id, name, available, capabilities }) => ({ id, name, available, capabilities })),
      roleId: session.agentId ?? null, roleName: roleName ?? null,
      providerSwitchInFlight: session.external?.providerSwitchInFlight === true || session.providerSwitchInFlight === true,
      prepareExecution: this.preparations ? actions.prepareExecution ?? unavailable : unavailable,
      approve: this.respondToApproval ? actions.approve ?? unavailable : unavailable,
      ...(worker && this.composer.writable && { superAgentEnabled: session.superAgentEnabled,
        superAgentRevision: session.superAgentRevision, workerSessionId: session.workerSessionId ?? null }),
      switchProvider: bound && this.composer.switchProvider ? actions.switchProvider ?? unavailable : unavailable
    };
  }

  async preparation(identity, sessionId, action, attemptId, authenticate) {
    if (!this.preparations || !this.inspector) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    const readScope = value => (this.inspector.readScope ?? this.inspector.scope).call(this.inspector, sessionId, value);
    const scope = await readScope(identity);
    const canonical = scope.logicalSessionId ?? scope.sessionId;
    const scopeKey = JSON.stringify([canonical, scope.sessionId, scope.routingVersion]);
    const key = value => JSON.stringify([value.deviceId, value.accountId, value.principalId, value.serverId]);
    const pinned = key(identity);
    const check = async () => {
      const fresh = authenticate();
      const current = await readScope(fresh);
      if (key(authenticate()) !== pinned || key(fresh) !== pinned || JSON.stringify([
        current.logicalSessionId ?? current.sessionId, current.sessionId, current.routingVersion
      ]) !== scopeKey) {
        throw deviceError("AUTHORITY_CHANGED", 403);
      }
    };
    await check();
    const preparation = action === "start" ? await this.preparations.start(canonical)
      : action === "cancel" ? await this.preparations.cancel(canonical, attemptId)
      : await this.preparations.current(canonical);
    await check();
    return { schemaVersion: 1, preparation };
  }

  /** Context window and account quota of a Session: the desktop ChatUsageBar data, read-only. */
  async usage(identity, id, { cached = false, freshAccount = false } = {}) {
    const { sessionId, session } = await this.session(id);
    if (!cached && !this.usageReader) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    // Live usage already resolves the binding and reads context. Only build the
    // stored fallback when a cached timeline or an older reader needs it.
    const live = cached ? null : await this.usageReader(sessionId, { requireFreshAccount: freshAccount }, session);
    const logical = live?.route ? null : await this.store.getLogicalSessionByLegacySessionId?.(sessionId);
    const binding = logical?.activeBinding ?? null;
    const providerId = binding?.providerId ?? session.external?.provider ?? "unknown";
    const modelId = session.external?.currentModel ?? null;
    const storedContext = cached ? await this.store.getSessionContextUsage?.(sessionId) : null;
    const cachedScope = cached && !this.cachedAccountUsage ? await this.accountScope?.(sessionId, providerId) : null;
    const storedAccount = !cached ? null : this.cachedAccountUsage
      ? await this.cachedAccountUsage(sessionId)
      : (await this.store.getProviderModelUsage?.(providerId, modelId))?.account;
    const cachedSnapshot = {
      route: { providerId, model: modelId, bindingId: binding?.bindingId ?? null,
        routingVersion: binding?.routingVersion ?? logical?.routingVersion ?? null },
      context: storedContext?.providerId === providerId
        && (!storedContext.bindingId || !binding?.bindingId || storedContext.bindingId === binding.bindingId)
        ? storedContext.context : null,
      account: (!cachedScope || storedAccount?.accountScope === cachedScope) ? storedAccount ?? null : null
    };
    const snapshot = cached ? cachedSnapshot : live;
    const number = value => (typeof value === "number" && Number.isFinite(value) ? value : null);
    const account = snapshot?.account && typeof snapshot.account === "object" ? snapshot.account : null;
    const context = snapshot?.context && typeof snapshot.context === "object" ? snapshot.context : null;
    const route = snapshot?.route ?? cachedSnapshot.route;
    return { schemaVersion: 1, sessionId,
      route: { providerId: String(route.providerId), modelId: route.model == null ? null : String(route.model),
        bindingId: route.bindingId == null ? null : String(route.bindingId),
        routingVersion: Number.isSafeInteger(route.routingVersion) ? route.routingVersion : null },
      accountFresh: cached ? false : snapshot?.accountFresh ?? null,
      context: context ? { usedTokens: number(context.usedTokens), contextWindow: number(context.contextWindow),
        remainingTokens: number(context.remainingTokens), usedPercent: number(context.usedPercent) } : null,
      account: clientAccountUsage(account, true) };
  }

  async configuration(identity, id, input = null, authenticate, browseProvider = null) {
    const resolved = await this.session(id);
    const { sessionId, session } = resolved;
    if (!this.composer) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (browseProvider !== null) {
      if (!isSessionOwner(identity) || !this.composer.models || !this.composer.switchProvider || input !== null
          || resolved.logicalSessionId !== id || !this.composer.providers().some(p =>
            p.id === browseProvider && p.available && p.supportsModels)) throw deviceError("PROVIDER_CAPABILITY_UNAVAILABLE", 409);
    }
    if (input !== null) {
      if (isSessionOwner(identity) && !this.composer.writable) throw deviceError("CAPABILITY_UNSUPPORTED", 403);
      if (!input || Array.isArray(input) || typeof input !== "object") throw deviceError("INVALID_CONFIGURATION", 400);
      if (Object.hasOwn(input, "permissions")) {
        if (!canEditPermissions(identity) || !authenticate || !this.composer.writable || !this.composer.updatePermissions)
          throw deviceError("CAPABILITY_UNSUPPORTED", 403);
        if (!isSessionOwner(identity) && ["coordinationShadow", "temporaryProcessing"].includes(session.sessionPurpose))
          throw deviceError("SESSION_KIND_UNSUPPORTED", 409);
        const { permissions, expectedRoutingVersion } = input;
        const guarded = Object.hasOwn(input, "expectedPermissionRevision");
        if (Object.keys(input).length !== (guarded ? 3 : 2) || !validPermissions(permissions, { presetOnly: !isSessionOwner(identity) }))
          throw deviceError("INVALID_CONFIGURATION", 400);
        if (id !== resolved.logicalSessionId || !Number.isSafeInteger(expectedRoutingVersion)
            || expectedRoutingVersion !== resolved.routingVersion) throw deviceError("STALE_SESSION_ROUTE", 409);
        if (guarded) {
          if (session.shadowOwnerSessionId || ["coordinationShadow", "temporaryProcessing"].includes(session.sessionPurpose)
              || !this.composer.supportsPermissions?.(session.external?.provider)) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
          if (input.expectedPermissionRevision !== sessionPermissionRevision(session)) throw deviceError("SESSION_PERMISSIONS_CHANGED", 409);
        }
        const fresh = authenticate();
        if (!canEditPermissions(fresh) || fresh.deviceId !== identity.deviceId || fresh.serverId !== identity.serverId
            || fresh.pairedDevice !== identity.pairedDevice || fresh.sshWorkspace !== identity.sshWorkspace) {
          throw deviceError("DEVICE_AUTH_CHANGED", 403);
        }
        return this.applyPermissions({ schemaVersion: 1, logicalSessionId: id, sessionId, routingVersion: expectedRoutingVersion },
          permissions, input.expectedPermissionRevision);
      }
      const keys = Object.keys(input).filter(key => key !== "expectedRoutingVersion");
      if (keys.length !== 1) throw deviceError("INVALID_CONFIGURATION", 400);
      const [key] = keys;
      if (isSessionOwner(identity) || key === "switchProvider" || Object.hasOwn(input, "expectedRoutingVersion")) {
        if (!isSessionOwner(identity) || !authenticate || !this.composer.writable) throw deviceError("CAPABILITY_UNSUPPORTED", 403);
        if (resolved.logicalSessionId !== id || !Number.isSafeInteger(input.expectedRoutingVersion)
            || input.expectedRoutingVersion !== resolved.routingVersion) throw deviceError("STALE_SESSION_ROUTE", 409);
        if (key === "switchProvider") {
          return this.switchWorkspaceProvider(identity, resolved, input[key], authenticate);
        }
      }
      const fields = { model: "switchModel", reasoningLevel: "switchReasoning", serviceTier: "switchServiceTier" };
      if (!Object.hasOwn(fields, key) || typeof input[key] !== "string"
          || !input[key].trim() || input[key].length > 256) throw deviceError("INVALID_CONFIGURATION", 400);
      const action = (await this.actions(session))[fields[key]];
      if (action?.available !== true) throw deviceError(action?.reason ?? "CAPABILITY_UNSUPPORTED", 409);
      if (isSessionOwner(identity)) {
        const fresh = authenticate?.();
        if (!sameSessionOwner(identity, fresh)) {
          throw deviceError("DEVICE_AUTH_CHANGED", 403);
        }
        await this.composer.update(sessionId, key, input[key], { expectedRoutingVersion: resolved.routingVersion,
          expectedLogicalSessionId: resolved.logicalSessionId });
      } else await this.composer.update(sessionId, key, input[key]);
    }
    const initialScope = this.composer.scope?.(browseProvider ?? session.external?.provider);
    const actionsBefore = input === null ? await this.actions(session) : null;
    if (browseProvider !== null && actionsBefore.switchProvider?.available !== true) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    const catalog = browseProvider === null ? await this.composer.read(sessionId)
      : { ...await this.composer.models(browseProvider), providerId: browseProvider };
    const scope = this.composer.scope?.(catalog.providerId);

    const current = input === null ? resolved : await this.session(sessionId);
    const actions = actionsBefore ?? await this.actions(current.session);
    return { schemaVersion: 1, sessionId, modelCatalogScope: initialScope === scope ? scope ?? null : null,
      ...(isSessionOwner(identity) && { providerId: catalog.providerId, routingVersion: current.routingVersion }),
      defaultModel: catalog.defaultModel ?? null, defaultReasoningLevel: catalog.defaultReasoningLevel ?? null,
      currentModel: catalog.currentModel ?? null,
      currentReasoningLevel: catalog.currentReasoningLevel ?? null,
      currentServiceTier: catalog.currentServiceTier ?? null,
      models: (catalog.models ?? []).map(model => ({ id: model.id, name: model.name,
        ...(model.audioInput === true && { audioInput: true }),
        serviceTiers: (model.serviceTiers ?? []).filter(tier => typeof tier?.id === "string" && typeof tier.name === "string")
          .map(({ id, name }) => ({ id, name })),
        reasoningLevels: model.reasoningLevels ?? [], defaultReasoningLevel: model.defaultReasoningLevel ?? null })),
      switchModel: actions.switchModel ?? { available: false },
      switchReasoning: actions.switchReasoning ?? { available: false },
      switchServiceTier: actions.switchServiceTier ?? { available: false, reason: "CAPABILITY_UNSUPPORTED" } };
  }

  // Only the newly created Session can consume this request. No caller-supplied
  // Session ID, source, filesystem path or grant is accepted in the message.
  prepareCreationMessage(identity, input, authenticate) {
    const { initialMessage: value } = input;
    if (value === undefined) return null;
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).some(k => !["text", "images", "files", "reasoningLevel", "serviceTier"].includes(k))
        || typeof value.text !== "string" || value.text.length > 16000 || parseSlashCommand(value.text)) {
      throw deviceError("INVALID_MESSAGE", 400);
    }
    const { text, images = [], files = [], reasoningLevel, serviceTier } = value;
    if (!Array.isArray(images) || !Array.isArray(files) || images.length + files.length > 8
        || (!text.trim() && !images.length && !files.length)) throw deviceError("INVALID_MESSAGE", 400);
    const uploads = [...files];
    const pins = images.map(image => {
      const pin = attachmentPin(image, { strict: true });
      if (pin && Object.keys(image).length !== 4) throw deviceError("INVALID_MESSAGE", 400);
      if (!pin) uploads.push(image);
      return pin;
    });
    if (!validImages(uploads) || files.some(file => !validAttachmentName(file.fileName)))
      throw deviceError("INVALID_MESSAGE", 400);
    if (!authenticate) throw deviceError("INVALID_CREDENTIAL", 401);
    if ((reasoningLevel !== undefined && (typeof reasoningLevel !== "string" || !reasoningLevel.trim() || reasoningLevel.length > 200))
        || (serviceTier !== undefined && !["default", "fast", "priority"].includes(serviceTier))) {
      throw deviceError("INVALID_CONFIGURATION", 400);
    }
    if (!this.admitReliableMessage || (images.length && !this.images) || (files.length && !this.files)) {
      throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    }
    const local = identity.kind === "local_user";
    const source = local ? { type: "desktop" } : { type: "remote-client", deviceId: identity.deviceId };
    const checkIdentity = () => {
      const current = authenticate();
      if (clientCommandPrincipalKey(current) !== clientCommandPrincipalKey(identity) || current.serverId !== identity.serverId)
        throw deviceError("INVALID_CREDENTIAL", 401);
    };
    return async session => {
      const id = session.id;
      const message = { text };
      if (images.length || files.length) {
        checkIdentity();
        if (images.length && !(await this.images.available(session))) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
        message.images = [];
        for (const [index, image] of images.entries()) {
          message.images.push(await (pins[index] ? this.images.reference(id, pins[index]) : this.images.import(id, image)));
        }
        if (files.length) {
          message.files = [];
          for (const file of files) message.files.push(await this.files.import(id, Buffer.from(file.dataBase64, "base64"), file.fileName));
        }
      }
      checkIdentity();
      const admission = await this.admitReliableMessage(id, message, source);
      if (!admission?.accepted) throw deviceError("INITIAL_MESSAGE_NOT_ACCEPTED", 503);
    };
  }

  async switchWorkspaceProvider(identity, resolved, value, authenticate) {
    const { sessionId, session, logicalSessionId, routingVersion } = resolved;
    const action = (await this.actions(session)).switchProvider;
    if (action?.available !== true) throw deviceError(action?.reason ?? "CAPABILITY_UNSUPPORTED", 409);
    const fresh = authenticate();
    if (!sameSessionOwner(identity, fresh)) {
      throw deviceError("DEVICE_AUTH_CHANGED", 403);
    }
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) {
      throw deviceError("INVALID_CONFIGURATION", 400);
    }
    const target = { schemaVersion: 1, logicalSessionId, sessionId, routingVersion };
    if (!this.composer.switchProvider || value.confirmed !== true) throw deviceError("CONFIRMATION_REQUIRED", 409);
    if (!this.composer.providers().some(p => p.id === value.providerId && p.available)) {
      throw deviceError("PROVIDER_CAPABILITY_UNAVAILABLE", 409);
    }
    const result = await this.composer.switchProvider(sessionId, value.providerId, undefined, routingVersion);
    if (!["committed", "waitingForTurn"].includes(result?.status)) throw deviceError("INVALID_SWITCH_RESULT", 502);
    return { ...target, providerId: value.providerId, status: result.status };
  }

  async applyPermissions(target, { sandbox, approvalPolicy }, expectedPermissionRevision) {
    await this.composer.updatePermissions(target.sessionId, { sandbox, approvalPolicy }, {
      expectedLogicalSessionId: target.logicalSessionId, expectedRoutingVersion: target.routingVersion,
      ...(expectedPermissionRevision && { expectedPermissionRevision })
    });
    return { ...target, sandbox, approvalPolicy };
  }

  async receipt(identity, requestId, syncTarget = false) {
    const live = identity.kind !== "local_user" && this.reliableMessagesInFlight.get(`${identity.deviceId}:${requestId}`);
    if (live && (!live.expiresAt || live.expiresAt > Date.now())) {
      const result = await live.operation;
      return syncTarget && live.syncSessionId ? { ...result, sessionId: live.syncSessionId } : result;
    }
    await this.schemaReady;
    const principalKey = clientCommandPrincipalKey(identity);
    const reliable = identity.kind === "local_user" ? null : await reliableReceipt(this.messageStore, identity, requestId,
      syncTarget, { reconcileCompleted: syncTarget });
    if (reliable) return reliable;
    const row = await this.messageStore.readClientCommandReceipt(principalKey, requestId);
    if (!row) throw deviceError("COMMAND_NOT_FOUND", 404);
    const key = `${principalKey}:${requestId}`;
    if (row.kind === "send" && ["dispatching", "unknown"].includes(row.status) && !this.inFlight.has(key)) {
      const deliveryId = `delivery:client:${createHash("sha256").update(key).digest("hex")}`;
      if (await this.messageStore.getMessageDelivery(deliveryId)) {
        await this.update(principalKey, requestId, "accepted", null);
        return this.receipt(identity, requestId);
      }
    }
    const kind = row.kind;
    const result = row.result_json ? JSON.parse(row.result_json) : null;
    return { schemaVersion: 1, requestId: row.request_id, sessionId: row.session_id, kind,
      status: row.status === "dispatching" && !this.inFlight.has(key) ? "unknown" : row.status,
      errorCode: row.error_code, updatedAt: row.updated_at,
      ...(row.kind === "send" && row.status === "accepted" && await this.messageStore.getMessageDelivery(`delivery:client:${createHash("sha256").update(key).digest("hex")}`)
        ? { messageId: `client:${createHash("sha256").update(key).digest("hex")}` } : {}),
      ...(row.result_json ? { [commandResultKey(kind)]: result } : {}) };
  }

  async commandCatalog(identity, id) {
    const { sessionId } = await this.session(id);
    if (!this.conversationCommands) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    const commands = await this.conversationCommands.list(sessionId);
    return { schemaVersion: 1, sessionId, commands: commands.map(({ requiredPermissions: _, ...command }) => ({
      ...command,
      canMutate: true
    })) };
  }

  async conversationCommand(identity, id, input, revalidateIdentity = null) {
    await this.schemaReady;
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some(key => !["requestId", "name", "arguments", "confirmed"].includes(key))
        || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")
        || (input.confirmed !== undefined && typeof input.confirmed !== "boolean")) throw deviceError("INVALID_COMMAND", 400);
    const command = { name: input.name, arguments: input.arguments };
    validateSessionCommand(command);
    // Fingerprint the submitted target, not a binding that a command may replace.
    const fingerprint = createHash("sha256").update(JSON.stringify([id, "conversation_command", command.name, command.arguments])).digest("hex");
    const existing = await this.messageStore.readClientCommandReceipt(identity.deviceId, input.requestId);
    if (existing) {
      if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
      return this.receipt(identity, input.requestId);
    }
    const { sessionId } = await this.session(id);
    if (sessionCommandNeedsConfirmation(command) && input.confirmed !== true) throw deviceError("COMMAND_CONFIRMATION_REQUIRED", 409);
    if (!this.conversationCommands) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    await this.conversationCommands.validate(sessionId, command);
    if (revalidateIdentity) {
      const current = revalidateIdentity();
      if (current.deviceId !== identity.deviceId) throw deviceError("INVALID_CREDENTIAL", 401);
      identity = current;
    }
    const key = `${identity.deviceId}:${input.requestId}`;
    this.intentKeys.get(identity.deviceId)?.add(input.requestId);
    const claim = await this.messageStore.claimClientCommandReceipt({ principal: identity.deviceId, requestId: input.requestId,
      sessionId, kind: "conversation_command", fingerprint });
    if (!claim.inserted) return this.receipt(identity, input.requestId);
    this.inFlight.add(key);
    try {
      const result = await this.conversationCommands.execute(sessionId, command,
        { type: "remote-client", deviceId: identity.deviceId, requestId: input.requestId,
          messageId: `client:${createHash("sha256").update(key).digest("hex")}` });
      // Explicit public projection, never expose raw Provider payloads.
      const text = typeof result?.text === "string" ? result.text : "命令已执行。";
      await this.update(identity.deviceId, input.requestId, "completed", null,
        { text: text.slice(0, 64000), truncated: text.length > 64000,
          ...(result?.conversationCleared === true ? { conversationCleared: true } : {}),
          ...(typeof result?.messageId === "string" ? { messageId: result.messageId } : {}) });
    } catch (error) {
      const rejected = error.commandStage === "validation";
      await this.update(identity.deviceId, input.requestId, rejected ? "rejected" : "unknown",
        rejected ? error.code ?? "INVALID_COMMAND_ARGUMENTS" : "COMMAND_OUTCOME_UNCERTAIN");
    } finally { this.inFlight.delete(key); }
    return this.receipt(identity, input.requestId);
  }

  pruneExpiredReceipts() {
    const now = Date.now();
    if (now < this.nextReceiptCleanupAt) return;
    this.nextReceiptCleanupAt = Infinity;
    this.messageStore.pruneExpiredReliableMessageReceipts(new Date(now - 86400000).toISOString()).then(
      ({ removed }) => { this.nextReceiptCleanupAt = removed === 100 ? 0 : now + 60000; },
      error => {
        this.nextReceiptCleanupAt = now + 60000;
        console.warn("[client-message] receipt cleanup deferred", error.code ?? error.name);
      }
    );
  }

  async interactionTarget(identity, id, authenticate) {
    const fresh = authenticate();
    if (!canEditPermissions(identity) || !canEditPermissions(fresh)
        || fresh.deviceId !== identity.deviceId || fresh.serverId !== identity.serverId)
      throw deviceError("ACCESS_DENIED",403);
    const target = await this.session(id);
    if (["coordinationShadow","temporaryProcessing"].includes(target.session.sessionPurpose))
      throw deviceError("ACCESS_DENIED",403);
    return target.sessionId;
  }

  async reliableMessage(identity, sessionId, input, authenticate, syncIntent) {
    await this.schemaReady;
    return acceptReliableMessage(this, identity, sessionId, input, authenticate, syncIntent);
  }

  async command(identity, sessionId, kind, input) {
    await this.schemaReady;
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some(k => !["requestId", ...(kind === "send" ? ["text", "images", "mentions", "schedule"] : [])].includes(k))
        || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")) throw deviceError("INVALID_COMMAND", 400);
    if (kind === "send" && (typeof input.text !== "string" || (!input.text.trim() && !input.images?.length) || input.text.length > 16000
      || parseSlashCommand(input.text))) throw deviceError("INVALID_MESSAGE", 400);
    const resolved = await this.session(sessionId);
    sessionId = resolved.sessionId;
    const images = input.images ?? [], mentions = input.mentions ?? [];
    if (!Array.isArray(images) || images.length > 8 || images.some(image => !image || typeof image !== "object"
      || Object.keys(image).some(key => !["fileName", "dataBase64"].includes(key))
      || typeof image.fileName !== "string" || image.fileName.length > 256
      || typeof image.dataBase64 !== "string" || image.dataBase64.length > 28 * 1024 * 1024
      || image.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.dataBase64)
      || !image.dataBase64.length)
      || images.reduce((sum, image) => sum + image.dataBase64.length / 4 * 3
        - (image.dataBase64.endsWith("==") ? 2 : image.dataBase64.endsWith("=") ? 1 : 0), 0) > 20 * 1024 * 1024) throw deviceError("INVALID_IMAGES", 400);
    if (images.length && !(await this.images?.available(resolved.session))) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
    if (!Array.isArray(mentions) || mentions.length > 8 || mentions.some(mention => !mention
      || Object.keys(mention).some(key => !["targetType", "targetId", "displayName"].includes(key))
      || !["project", "session", "skill", "mcp"].includes(mention.targetType) || typeof mention.targetId !== "string"
      || !mention.targetId.trim() || mention.targetId.length > 200 || typeof mention.displayName !== "string"
      || !mention.displayName || mention.displayName.length > 200)) throw deviceError("INVALID_MENTIONS", 400);
    if (input.schedule !== undefined) {
      const schedule = input.schedule;
      if (!this.schedule) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
      if (!schedule || Array.isArray(schedule) || typeof schedule !== "object" || images.length || mentions.length
        || Object.keys(schedule).some(key => !["runAt", "expiresAt", "intervalSeconds", "name", "timezone", "missedPolicy"].includes(key))
        || ("name" in schedule && (typeof schedule.name !== "string" || !schedule.name.trim() || schedule.name.length > 80))
        || ("timezone" in schedule && (typeof schedule.timezone !== "string" || !schedule.timezone.trim() || schedule.timezone.length > 128))
        || ("missedPolicy" in schedule && !["skip", "coalesce_once"].includes(schedule.missedPolicy))
        || typeof schedule.runAt !== "string" || !Number.isFinite(Date.parse(schedule.runAt))
        || (schedule.expiresAt != null && (typeof schedule.expiresAt !== "string"
          || !Number.isFinite(Date.parse(schedule.expiresAt)) || Date.parse(schedule.expiresAt) <= Date.parse(schedule.runAt)))
        || (schedule.intervalSeconds != null && (!Number.isInteger(schedule.intervalSeconds)
          || schedule.intervalSeconds < 60 || schedule.intervalSeconds > 31536000))) throw deviceError("INVALID_SCHEDULE", 400);
    }
    // Preserve the fingerprint of existing text-only receipts across upgrades.
    const payload = [sessionId, kind, input.text ?? null];
    if (images.length || mentions.length) payload.push(images, mentions);
    if (input.schedule) payload.push(input.schedule);
    const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const existing = await this.messageStore.readClientCommandReceipt(identity.deviceId, input.requestId);
    if (existing) {
      if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
      return this.receipt(identity, input.requestId);
    }
    if (input.schedule && Date.parse(input.schedule.runAt) <= Date.now()) throw deviceError("INVALID_SCHEDULE", 400);
    const actions = await this.actions(resolved.session);
    const action = kind === "send" ? actions.send : actions.interrupt;
    if (action?.available !== true) throw deviceError(action?.reason ?? "CAPABILITY_UNSUPPORTED", 409);
    const key = `${identity.deviceId}:${input.requestId}`;
    this.intentKeys.get(identity.deviceId)?.add(input.requestId);
    const claim = await this.messageStore.claimClientCommandReceipt({ principal: identity.deviceId, requestId: input.requestId,
      sessionId, kind, fingerprint });
    if (!claim.inserted) return this.receipt(identity, input.requestId);
    this.inFlight.add(key);
    const commandSource = { type: "remote-client", deviceId: identity.deviceId,
      messageId: `client:${createHash("sha256").update(key).digest("hex")}` };
    try {
      if (kind === "send" && input.schedule) await this.schedule(sessionId, input.text, input.schedule, identity);
      else if (kind === "send") {
        const attachments = [];
        for (const image of images) attachments.push(await this.images.import(sessionId, image));
        await this.send(sessionId, { text: input.text, ...(attachments.length ? { images: attachments } : {}),
          ...(mentions.length ? { mentions } : {}) }, commandSource);
      }
      else await this.stop(sessionId, commandSource, {
        expectedTurnId: resolved.session.executionTurn?.turnId ?? resolved.session.external?.activeTurnId,
        expectedBindingId: resolved.session.executionTurn?.bindingId
      });
      await this.update(identity.deviceId, input.requestId, kind === "send" ? "accepted" : "stop_requested", null);
    } catch {
      // Failure can occur after side effects. Never auto-replay an uncertain command.
      await this.update(identity.deviceId, input.requestId, "unknown", "COMMAND_OUTCOME_UNCERTAIN");
    } finally { this.inFlight.delete(key); }
    return this.receipt(identity, input.requestId);
  }

  async update(deviceId, requestId, status, errorCode, result = null) {
    const {changed} = await this.messageStore.settleClientCommandReceipt(deviceId, requestId, status, errorCode, result);
    if (!changed) return;
    if (this.onReceiptChanged) void this.receipt({ deviceId }, requestId).then(receipt => this.onReceiptChanged?.(deviceId, receipt)).catch(() => {});
  }
}
