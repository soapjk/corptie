import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { coordinationDomainOperations } from "../store/coordinationDomainContract.mjs";

export class AsyncCoordinationPort {
  constructor({ store }) {
    if (typeof store?.command !== "function" || typeof store?.query !== "function") {
      throw new TypeError("Coordination requires the asynchronous central Store; synchronous fallback is forbidden.");
    }
    this.store = store;
  }
  async invoke(operation, args, recoverRecipient) {
    const value = await (operation.kind === "read"
      ? this.store.query(operation.method, args) : this.store.command(operation.method, args));
    if (value?.coordinationOutcome === "refused") {
      // The Store confirms admission did not occur. Never replay a transport
      // failure, a committed answer, or a second refusal.
      if (value.error.code === "SHADOW_SESSION_PREPARING" && recoverRecipient) {
        await recoverRecipient();
        return this.invoke(operation, args);
      }
      throw Object.assign(new Error(value.error.message), value.error);
    }
    if (operation.service === "channels" && operation.serviceMethod === "taskLineage" && value) {
      return { ...value, ancestors: new Set(value.ancestors) };
    }
    return value;
  }
}

export class AsyncCollaborationCore extends AsyncCoordinationPort {}
export class AsyncSessionChannelService extends AsyncCoordinationPort {
  constructor(options) {
    super(options);
    this.publishSessionItem = options.publishSessionItem;
    this.pendingChannelRequests = new Map();
    this.pendingRequestRoutes = new Map();
  }

  async initializePendingRequests() {
    const routes = await this.listPendingRequestRoutes();
    for (const route of routes) this.rememberPendingRequest(route);
  }

  rememberPendingRequest(route) {
    this.pendingRequestRoutes.set(route.requestId, route);
  }

  pendingRequestForSession(sessionId) {
    let latest = null;
    for (const route of this.pendingRequestRoutes.values()) {
      if (route.requestingSessionId === sessionId && (!latest || route.createdAt >= latest.createdAt)) latest = route;
    }
    return latest;
  }

  hasPendingRequestRoute(requestId) {
    return this.pendingRequestRoutes.has(requestId);
  }

  async waitForRequestCreation(requestId, ownerSessionId) {
    const route = this.pendingRequestRoutes.get(requestId);
    if (route?.creation && (!ownerSessionId || route.requestingSessionId === ownerSessionId)) await route.creation;
  }

  async invoke(operation, args) {
    const result = await super.invoke(operation, args);
    if (operation.kind === "write" && result?.requestId) {
      if (result.status === "pending") this.rememberPendingRequest({
        requestId: result.requestId, requestingSessionId: result.requestingSessionId, createdAt: result.createdAt
      });
      else this.pendingRequestRoutes.delete(result.requestId);
    }
    return result;
  }

  async requestChannel(input) {
    if (!this.publishSessionItem) return this.invoke(coordinationDomainOperations.sessionChannelRequestChannel, [input]);
    const key = JSON.stringify([input.requestingSessionId,input.idempotencyKey]);
    const pending = this.pendingChannelRequests.get(key);
    if (pending) {
      if (!isDeepStrictEqual(input,pending.input)) throw Object.assign(new Error("Channel request parameters changed."),
        {code:"CHANNEL_IDEMPOTENCY_CONFLICT",statusCode:409});
      return pending.operation;
    }
    const operation = this.forwardChannelRequest(input,key).finally(() => this.pendingChannelRequests.delete(key));
    this.pendingChannelRequests.set(key,{input,operation});
    return operation;
  }

  async forwardChannelRequest(input,key) {
    const requestId = input.requestId || "channel_request:" + createHash("sha256").update(key).digest("hex");
    const args = {...input,requestId};
    const preview = await this.previewChannelRequest(args);
    const operation = coordinationDomainOperations.sessionChannelRequestChannel;
    if (!preview?.sessionId) return this.invoke(operation, [args]);
    const { sessionId, item, requestingSessionId, createdAt } = preview;
    const committed = Promise.resolve().then(() => this.invoke(operation, [{ ...args, requiresExplicitConfirmation: true }]));
    this.rememberPendingRequest({ requestId, requestingSessionId, createdAt, creation: committed });
    this.publishSessionItem(sessionId,item);
    try {
      const result = await committed;
      if (result.status !== "pending") this.publishSessionItem(sessionId,{...item,status:result.status,
        collaborationConfirmationStatus:result.status});
      return result;
    } catch (error) {
      this.pendingRequestRoutes.delete(requestId);
      this.publishSessionItem(sessionId,{...item,status:"failed",collaborationConfirmationStatus:"failed"});
      throw error;
    }
  }

  failRequest(requestId, error) {
    const failure = { code: error?.code ?? "CHANNEL_TARGET_PREPARATION_FAILED", message: error?.message ?? String(error) };
    return this.invoke(coordinationDomainOperations.sessionChannelFailRequest, [requestId, failure]);
  }
}
export class AsyncSessionChannelMailboxService extends AsyncCoordinationPort {}
export class AsyncExecutionChecklistRepository extends AsyncCoordinationPort {}
export class AsyncExecutionChecklistService extends AsyncCoordinationPort {
  constructor(options) {
    super(options);
    this.repository = new AsyncExecutionChecklistRepository(options);
  }
  scope(context){return this.store.query('executionChecklistScope',[{metadata:context?.metadata??null,binding:context?.binding??null}]);}
}
export class AsyncCoordinationProgressService extends AsyncCoordinationPort {}
export class AsyncSessionMailboxService extends AsyncCoordinationPort {
  wake(sessionId,operationId=null){return this.store.command("scheduleSessionMailboxWake",[sessionId,operationId]);}
  notify(logical){return this.store.command("notifySessionMailbox",[typeof logical==="string"?logical:logical.logicalSessionId]);}
  async syncQueuedOperations(register) {
    let after = 0, pendingAfter = 0;
    do {
      const page = await this.store.command("synchronizeMailboxQueuePage", [{ after, pendingAfter, limit: 100 }]);
      for (const { sessionId, operationId } of page.queued) await register(sessionId, operationId);
      after = page.nextCursor;
      pendingAfter = page.pendingAfter ?? 0;
    } while (after || pendingAfter);
  }
}

export function installCoordinationMethods(Class, service) {
  for (const operation of Object.values(coordinationDomainOperations)) {
    if (operation.service !== service) continue;
    if (Object.hasOwn(Class.prototype, operation.serviceMethod)) continue;
    Object.defineProperty(Class.prototype, operation.serviceMethod, {
      value: function (...args) { return this.invoke(operation, args); }, configurable: false
    });
  }
}

installCoordinationMethods(AsyncCollaborationCore, "core");
installCoordinationMethods(AsyncSessionChannelService, "channels");
installCoordinationMethods(AsyncSessionChannelMailboxService, "channelMailbox");
installCoordinationMethods(AsyncExecutionChecklistService, "checklists");
installCoordinationMethods(AsyncExecutionChecklistRepository, "checklistRepository");
installCoordinationMethods(AsyncCoordinationProgressService, "progress");
installCoordinationMethods(AsyncSessionMailboxService, "mailbox");
