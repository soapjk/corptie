import { CodexAppServerClient } from "../../adapters/codexAppServer.mjs";

export class CodexProviderRuntime {
  constructor(options = {}) {
    this.client = options.client ?? new CodexAppServerClient(options);
  }

  get notifications() { return this.client.notifications; }

  initialize(...args) { return this.client.initialize(...args); }
  executeCommand(...args) { return this.client.executeCommand(...args); }
  bindThreadToolContext(...args) { return this.client.bindThreadToolContext(...args); }
  confirmThreadToolPlan(...args) { return this.client.confirmThreadToolPlan(...args); }
  restoreThreadToolPlanConfirmation(...args) { return this.client.restoreThreadToolPlanConfirmation(...args); }
  close(...args) { return this.client.close(...args); }
  archiveThread(...args) { return this.client.archiveThread(...args); }
  deleteThread(...args) { return this.client.deleteThread(...args); }
  execResumeThread(...args) { return this.client.execResumeThread(...args); }
  ensureThreadResumed(...args) { return this.client.ensureThreadResumed(...args); }
  inspectThreadResume(...args) { return this.client.inspectThreadResume(...args); }
  forkThread(...args) { return this.client.forkThread(...args); }
  readLastThreadTurn(...args) { return this.client.readLastThreadTurn(...args); }
  clearThreadGoal(...args) { return this.client.clearThreadGoal(...args); }
  interruptTurn(...args) { return this.client.interruptTurn(...args); }
  probeTurnExecution(...args) { return this.client.probeTurnExecution(...args); }
  inspectEmptyThreadForRouteCommit(...args) { return this.client.inspectEmptyThreadForRouteCommit(...args); }
  readMissingFinalItems(...args) { return this.client.readMissingFinalItems(...args); }
  liveItemForThread(...args) { return this.client.liveItemForThread(...args); }
  liveItemsForThread(...args) { return this.client.liveItemsForThread(...args); }
  attachManagedImagesToLiveItem(...args) { return this.client.attachManagedImagesToLiveItem(...args); }
  readAccountRateLimits(...args) { return this.client.readAccountRateLimits(...args); }
  readThreadStoragePath(...args) { return this.client.readThreadStoragePath(...args); }
  readThreadForLegacyHistoryRepair(...args) { return this.client.readThreadForLegacyHistoryRepair(...args); }
  respondToApproval(...args) { return this.client.respondToApproval(...args); }
  respondToUserInput(...args) { return this.client.respondToUserInput(...args); }
  resumeThread(...args) { return this.client.resumeThread(...args); }
  runEphemeralPrompt(...args) { return this.client.runEphemeralPrompt(...args); }
  setThreadName(...args) { return this.client.setThreadName(...args); }
  startThread(...args) { return this.client.startThread(...args); }
  stabilizeRecoveryThread(...args) { return this.client.stabilizeRecoveryThread(...args); }
  startTurn(...args) { return this.client.startTurn(...args); }
  tokenUsageForThread(...args) { return this.client.tokenUsageForThread(...args); }
  updateThreadSettings(...args) { return this.client.updateThreadSettings(...args); }
  unarchiveThread(...args) { return this.client.unarchiveThread(...args); }
}

export function createCodexProviderRuntime(options = {}) {
  return new CodexProviderRuntime(options);
}
