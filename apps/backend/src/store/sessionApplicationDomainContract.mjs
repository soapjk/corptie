const reads = ["readContextMentionTargets", "readContextSessionIds", "readMessageContextInputs", "readSessionErasure", "listSessionErasures", "listOrphanProjectDiscussions", "readSessionWorkspacePresentation", "readBoundWorkerSessionForActor", "readSessionExecutionPolicy", "readSessionDispatchContext", "readProjectChatContext", "assertSessionMessageDispatchAllowed"];
const writes = ["drainSessionErasurePage", "advanceSessionErasure", "replaySessionErasure", "applyProviderChoicePrompt", "bindExistingManagedSessionAgent", "upsertManagedProviderSession", "commitManagedProviderWorkspaceProjection", "commitProviderSessionRoute", "persistCreatedProviderSession", "commitCreatedSessionReservation", "persistSessionModelConfiguration", "persistSessionPermissions", "retireRepositoryWorktreeSessions", "retireDeletedProjectDiscussion", "resetStartupSessionBinding", "removeSessionApplicationBinding", "rerouteUnsentMessageDelivery"];
export const sessionApplicationDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
