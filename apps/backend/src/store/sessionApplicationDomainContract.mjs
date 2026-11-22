const reads = ["readSessionWorkspacePresentation", "readBoundTaskForActor", "readSessionExecutionPolicy", "readSessionDispatchContext", "readWorkChatContext", "readTaskLifecycleDispatchBlocker"];
const writes = ["applyProviderChoicePrompt", "bindExistingManagedSessionAgent", "upsertManagedProviderSession", "commitManagedProviderWorkspaceProjection", "reviseBoundTaskForActor", "commitProviderSessionRoute", "persistCreatedProviderSession", "commitCreatedSessionReservation", "persistSessionModelConfiguration", "retireProjectWorktreeSessions", "removeSessionApplicationBinding", "rerouteUnsentMessageDelivery"];
export const sessionApplicationDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
