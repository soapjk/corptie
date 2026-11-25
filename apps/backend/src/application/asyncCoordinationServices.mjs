import { coordinationDomainOperations } from "../store/coordinationDomainContract.mjs";

export class AsyncCoordinationPort {
  constructor({ store }) {
    if (typeof store?.command !== "function" || typeof store?.query !== "function") {
      throw new TypeError("Coordination requires the asynchronous central Store; synchronous fallback is forbidden.");
    }
    this.store = store;
  }
  async invoke(operation, args) {
    const value = await (operation.kind === "read"
      ? this.store.query(operation.method, args) : this.store.command(operation.method, args));
    if (value?.coordinationOutcome === "refused") {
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
    const page = await this.store.command("synchronizeMailboxQueuePage", [{ after: this.queueSyncCursor ?? 0, limit: 100 }]);
    this.queueSyncCursor = page.nextCursor;
    for (const { sessionId, operationId } of page.queued) await register(sessionId, operationId);
    return page;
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
