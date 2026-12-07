const reads = ["readContextMentionTargets", "readContextSessionIds", "readMessageContextInputs", "readSessionErasure", "listSessionErasures", "readSessionWorkspacePresentation", "readBoundTaskForActor", "readSessionExecutionPolicy", "readSessionDispatchContext", "readProjectChatContext", "assertSessionMessageDispatchAllowed"];
const writes = ["drainSessionErasurePage", "advanceSessionErasure", "replaySessionErasure", "applyProviderChoicePrompt", "bindExistingManagedSessionAgent", "upsertManagedProviderSession", "commitManagedProviderWorkspaceProjection", "reviseBoundTaskForActor", "commitProviderSessionRoute", "persistCreatedProviderSession", "commitCreatedSessionReservation", "persistSessionModelConfiguration", "retireRepositoryWorktreeSessions", "resetStartupSessionBinding", "removeSessionApplicationBinding", "rerouteUnsentMessageDelivery"];
export const sessionApplicationDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
