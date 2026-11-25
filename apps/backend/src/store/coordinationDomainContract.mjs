// Explicit, finite domain operations. Neither SQL nor executable callbacks cross this port.
export const coordinationDomainServices = Object.freeze({
  core: Object.freeze({
    prefix: "CoordinationCore",
    read: Object.freeze(['getRole', 'getRoleForSession', 'resolveRoleBySessionName', 'listRoles', 'getAgent', 'getAgentForSession', 'resolveAgentBySessionName', 'listAgents', 'getService', 'listServices', 'listServiceConsumers', 'getTaskConfirmation', 'hasConfirmedSessionRoute', 'listTaskConfirmationsForSession', 'pendingTaskConfirmationForSession', 'getTask', 'getTaskForTask', 'hasTask', 'getChannel', 'resolveDirectReplyRoute', 'listInbox', 'listOutbox', 'listTasks', 'listMessages', 'listArtifacts', 'listEvents', 'getDelivery', 'listDeliveriesForTask', 'getDeliveryEnvelope', 'listPendingDeliveries', 'listQueuedDeliveriesForAgent', 'listQueuedDeliveries']),
    write: Object.freeze(['initialize', 'registerRole', 'registerAgent', 'bindSession', 'unbindSession', 'detachSession', 'detachMissingSessionBindings', 'registerService', 'updateService', 'addServiceConsumer', 'createTask', 'proposeTask', 'discardPendingTaskConfirmation', 'confirmTaskConfirmation', 'rejectTaskConfirmation', 'rerouteTaskRecipient', 'accept', 'reject', 'startWorking', 'askForInformation', 'replyWithInformation', 'reply', 'submitResult', 'beginVerification', 'complete', 'requestRevision', 'cancel', 'cancelByUser', 'retryDeliveryByUser', 'retryDeliveryAfterInfrastructureRepair', 'claimDelivery', 'recoverInterruptedDeliveries', 'reconcileCompletedAgentWork', 'updateDelivery', 'recordDeliveryEvent'])
  }),
  channels: Object.freeze({
    prefix: "SessionChannel",
    read: Object.freeze(['resolveParentChildAuthorization', 'taskLineage', 'assertDirectRoute', 'resolveTaskFamilyAuthorization', 'resolveAutomaticAuthorization', 'getRequest', 'pendingRequestForSession', 'findActiveChannel', 'hasChannelHistory', 'getChannel', 'listChannels', 'upwardReportReceipt', 'listMessages', 'listMessagePage', 'listPendingDeliveries', 'listQueuedDeliveries', 'getDelivery', 'getDeliveryByMessage', 'getDeliveryEnvelope']),
    write: Object.freeze(['requestChannel', 'tryConfirmPendingPolicyRequest', 'authorizedSendReceipt', 'confirmRequest', 'rejectRequest', 'failRequest', 'sendMessage', 'revokeChannel', 'updateDelivery', 'claimDelivery', 'resolveDeliveryRoute'])
  }),
  channelMailbox: Object.freeze({
    prefix: "ChannelMailbox",
    read: Object.freeze(['listWakeDeliveries', 'queueCreatedAt', 'findQueuedHead', 'getBatchForDelivery', 'getItems', 'mixedReports']),
    write: Object.freeze(['recoverInterruptedBatches', 'reconcileUncertainBatches', 'shouldWake', 'candidates', 'waitMs', 'prepareBatch', 'prepareMixedReports', 'mark'])
  }),
  mailbox: Object.freeze({
    prefix: "SessionMailbox",
    read: Object.freeze(['logical', 'settings', 'rows', 'get', 'raw', 'summary', 'canRetarget']),
    write: Object.freeze(['setPaused', 'mutate', 'validate', 'cancelQueued', 'retargetUnstarted', 'adopt', 'canDispatchOperation', 'reportDispatchBlock', 'dispatchDecision', 'validateOperation', 'enqueueExternalOperation', 'receiveEvent', 'importQueuedAutomations', 'settleAdopted'])
  }),
  checklists: Object.freeze({
    prefix: "ExecutionChecklist",
    read: Object.freeze(['read', 'task', 'scope', 'resolveAssignment', 'display', 'result']),
    write: Object.freeze(['save', 'publish', 'mutate', 'control', 'retireLegacyContinuations'])
  }),
  checklistRepository: Object.freeze({
    prefix: "ExecutionChecklistRepository",
    read: Object.freeze(['get', 'runtime', 'waits', 'activeForSession', 'activePage', 'planForBatch']),
    write: Object.freeze(['save', 'saveRuntime', 'wait', 'clearWait', 'bindBatch'])
  }),
  progress: Object.freeze({
    prefix: "CoordinationProgress",
    read: Object.freeze(['batch', 'latest', 'facts', 'reportDispatches', 'resolveHostBatch', 'reportBatch', 'page']),
    write: Object.freeze(['ensure', 'attach', 'scheduleDispatch', 'schedule', 'removeBatchCard', 'refresh', 'refreshGroup', 'milestone', 'annotate', 'correlateReports', 'scheduleTask', 'adoptManualTask', 'annotateHostReports', 'report'])
  }),
  budget: Object.freeze({
    prefix: "VerificationBudget",
    read: Object.freeze(['defaultLimit', 'defaultEnabled', 'operationRoot', 'current', 'operationForSession', 'operationPaused', 'operationBlock', 'captureAutomationOwner', 'policy', 'read', 'ancestorTaskIds', 'list', 'relatedStates', 'instructionState', 'stateForOperation', 'inspectScope', 'inspect', 'contextForSession', 'records', 'pausedForSession', 'snapshot', 'taskCanManage', 'pendingNotices', 'notice']),
    write: Object.freeze(['setDefault', 'capturePolicy', 'updatePolicy', 'reserve', 'finish', 'extend', 'stop', 'requestResume', 'recover', 'control', 'notifyOperationPaused', 'notifyPaused', 'resumeBudget', 'onRuntimeEvent'])
  }),
  shadow: Object.freeze({
    prefix: "CoordinationShadow",
    read: Object.freeze(['forMain', 'forShadow', 'needsManagement', 'inspect', 'resolveRecipient', 'validateRequest', 'assertRecipient', 'summary', 'owner', 'automationOwner', 'assertDelegate', 'deliveryEvidence', 'validateDecision', 'deliveryBlockContext', 'validateDeliveryEvent', 'pendingRequests']),
    write: Object.freeze(['reserve', 'retryAfterLifecycleChange', 'channelRecipient', 'captureAutomationOwner', 'revise', 'recordDelivery', 'admitReadyChildren', 'restoreUnstartedDeliveryNotice', 'publish', 'admit', 'deliverRequest', 'reconcileMailbox', 'recover', 'answer', 'deliveryBlocked'])
  }),
  dispatch: Object.freeze({
    prefix: "TaskCoordination",
    read: Object.freeze(['get', 'listForParent', 'receipt', 'pendingCreation', 'reuseNotice', 'reportOwner', 'sourceContext', 'pendingShadowReview', 'pendingShadowReviewTargets', 'deliveryNeedsRevisionReview', 'adoptedExecution']),
    write: Object.freeze(['update', 'retireDuplicateCreation', 'acceptDispatch', 'validateMailbox', 'retryDispatch', 'onRuntimeEvent', 'scheduleReports', 'observeChildOperation', 'activateShadow', 'handleModeChanged', 'flushReports', 'recordResultReceipt', 'reconcileReportedResult', 'resumeManagement', 'recover'])
  }),
  decisions: Object.freeze({
    prefix: "CoordinationDecision",
    read: Object.freeze(['get', 'pending', 'validate', 'invalid', 'prepareAnswer']),
    write: Object.freeze(['propose', 'publish', 'reconcilePlan', 'repairExisting', 'retire', 'answer', 'recoverLegacyPage'])
  }),
  continuations: Object.freeze({
    prefix: "ExecutionChecklistContinuation",
    read: Object.freeze(['owner','operationFact','coverage','resolveWait','manualChildWaits','validate']),
    write: Object.freeze(['changed','schedule','reconcile','drive','update','notice','publish','onTurnSettled','onDependencyChanged','bindInstructionResume','retargetOperation','bindDecisionAnswer','recordDeliveredChild','pauseTurn','recover','onRuntimeEvent'])
  }),
  collaboration:Object.freeze({
    prefix:"SessionCollaboration",
    read:Object.freeze(['capabilities','discoverSessions','getSession','listTasks','getTask','coordinationScope','assertDirectChild','prepareCoordinationDispatch','readCreationFileAuthority','readTaskCreationPreflight','taskCreationRecovery','prepareChildDiscard','prepareTaskStart']),
    write:Object.freeze(['createTask','relateTasks','shareArtifact','prepareChildTasksBatch','prepareTaskCreation','completeTaskCreation','completeTaskStart','prepareChannelRequestTarget','prepareTaskConfirmationTarget','ensureTaskRecipientSession'])
  }),
  requests:Object.freeze({prefix:"CoordinationRequest",
    read:Object.freeze(['get','forShadow','accepts','owner','index','dependency','dispatches','supplementPending','assertDelegate','retryable','reclaimAuthority']),
    write:Object.freeze(['admit','migrateQueued','schedule','prepareRun','saveContext','prepareSessionCreation','beginExecution','recordNativeReceipt','settleNativeTurn','relate','retry','cancel','cancelForMain','preview','publishDispatch','publish','finish','projectFailure','publishStatus','wakeDependents','reclaim','completeReclaim','failReclaim','recover'])
  }),
  turns:Object.freeze({prefix:"CoordinationTurn",
    read:Object.freeze(['taskFor','executionContext','continuationGaps','enabled','state','continuationFor','isUnsentContinuation','shadowReviewReference','handoffContext','assertCurrent','planningPayload','turnStatus','live','reviewFailure']),
    write:Object.freeze(['policyChanged','queueContinuation','recoverPendingShadowReviews','recover','admit','checkpoint','progress','applyPlan','settle'])
  }),
  reads:Object.freeze({prefix:"CoordinationRead",read:Object.freeze(['execute','scope','diagnostics','revisionFor','validateExternalRead']),write:Object.freeze([])}),
  childDelivery:Object.freeze({prefix:"ChildDelivery",
    read:Object.freeze(['getOperation','prepareCapture','validateCapture','validateArtifactRead','artifactVersions','checkRequiredOutputs','assertChildIdle','assertDeliveryIdle','reviewMatchesLatestDispatch','assertAuthority','authorizesCleanup','hold','automationAllowed','refreshScope','integrationOwners','read','listParentDeliveries','present']),
    write:Object.freeze(['claimOperation','wake','requestShadowDelivery','prepareShadow','commitShadow','preparationFailed','refreshInputs','advance','retry','onRepositoryCommitReleased','recover','onRuntimeEvent'])}),
  childReclamation:Object.freeze({prefix:"ChildReclamation",read:Object.freeze(['prepare']),write:Object.freeze(['schedule','failed','purge'])}),
});

export const coordinationDomainOperations = Object.freeze(Object.fromEntries(
  Object.entries(coordinationDomainServices).flatMap(([service, definition]) =>
    ["read", "write"].flatMap(kind => definition[kind].map(method => {
      const operation = definition.prefix[0].toLowerCase() + definition.prefix.slice(1) + method[0].toUpperCase() + method.slice(1);
      return [operation, Object.freeze({ method: operation, kind, service, serviceMethod: method })];
    }))))) ;

export const coordinationDomainContract = Object.freeze({
  ...coordinationDomainOperations,
  recoverCoordinationTurns:{method:"recoverCoordinationTurns",kind:"write"},
  recoverCoordinationShadowReviews:{method:"recoverCoordinationShadowReviews",kind:"write"},
  requestNativeChildReclamation:{method:"requestNativeChildReclamation",kind:"write"},
  retryChildModelReview:{method:"retryChildModelReview",kind:"write"},
  reconcileChildReclamationHistory:{method:"reconcileChildReclamationHistory",kind:"write"},
  previewChildReclamationHistory:{method:"previewChildReclamationHistory",kind:"read"},
  readChildDeliveryTaskStatus:{method:"readChildDeliveryTaskStatus",kind:"read"},
  readCoordinationStartupPage: {method:"readCoordinationStartupPage",kind:"read"},
  failCoordinationDeliveryRoute: {method:"failCoordinationDeliveryRoute",kind:"write"},
  removeUnstartedCoordinationMessage: {method:"removeUnstartedCoordinationMessage",kind:"write"},
  scheduleSessionMailboxWake: {method:"scheduleSessionMailboxWake",kind:"write"},
  notifySessionMailbox: {method:"notifySessionMailbox",kind:"write"},

  readCollaborationDeliveryRoute: {method:"readCollaborationDeliveryRoute",kind:"read"},
  assertCollaborationDeliveryRoute: {method:"assertCollaborationDeliveryRoute",kind:"read"},
  inspectCollaborationDeliverySession: {method:"inspectCollaborationDeliverySession",kind:"read"},
  enqueueCollaborationDelivery: {method:"enqueueCollaborationDelivery",kind:"write"},
  synchronizeChannelDeliveryQueue: {method:"synchronizeChannelDeliveryQueue",kind:"write"},
  prepareCollaborationDeliveryDispatch: {method:"prepareCollaborationDeliveryDispatch",kind:"write"},
  prepareSessionChannelDeliveryDispatch: {method:"prepareSessionChannelDeliveryDispatch",kind:"write"},
  settleCoordinationDeliveryDispatch: {method:"settleCoordinationDeliveryDispatch",kind:"write"},

  childDeliveryNotifyShadowBlocked:{method:"childDeliveryNotifyShadowBlocked",kind:"write"},
  readExecutionChecklistTool:{method:"readExecutionChecklistTool",kind:"read"},
  mutateExecutionChecklistTool:{method:"mutateExecutionChecklistTool",kind:"write"},
  readVerificationBudgetTool:{method:"readVerificationBudgetTool",kind:"read"},
  readSessionMailboxTool:{method:"readSessionMailboxTool",kind:"read"},
  mutateSessionMailboxTool:{method:"mutateSessionMailboxTool",kind:"write"},
  performCoordinationTaskAction:{method:"performCoordinationTaskAction",kind:"write"},
  readCoordinationParticipantTask:{method:"readCoordinationParticipantTask",kind:"read"},
  readCollaborationOverview:{method:"readCollaborationOverview",kind:"read"},
  readCoordinationRecipientAlias:{method:"readCoordinationRecipientAlias",kind:"read"},
  readCoordinationSessionByName:{method:"readCoordinationSessionByName",kind:"read"},
  readCoordinationRequestReference:{method:"readCoordinationRequestReference",kind:"read"},
  readCollaborationSessionEligibility:{method:"readCollaborationSessionEligibility",kind:"read"},
  recordManualChildStop: {method:"recordManualChildStop",kind:"write"},
  readPendingCoordinationEffects: { method: "readPendingCoordinationEffects", kind: "read" },
  readCoordinationEffect: { method: "readCoordinationEffect", kind: "read" },
  claimCoordinationEffect: { method: "claimCoordinationEffect", kind: "write" },
  settleCoordinationEffect: { method: "settleCoordinationEffect", kind: "write" },
  recoverCoordinationEffects: { method: "recoverCoordinationEffects", kind: "write" },
  synchronizeMailboxQueuePage: { method: "synchronizeMailboxQueuePage", kind: "write" },
  admitVerificationExecution: { method: "admitVerificationExecution", kind: "write" },
  readVerificationInterruptAuthority: { method: "readVerificationInterruptAuthority", kind: "read" },
  prepareCoordinationDispatchExecution: { method: "prepareCoordinationDispatchExecution", kind: "write" },
  commitCoordinationDispatchExecution: { method: "commitCoordinationDispatchExecution", kind: "write" },
  failCoordinationDispatchExecution: { method: "failCoordinationDispatchExecution", kind: "write" }
  ,prepareCoordinationShadowCreation: { method: "prepareCoordinationShadowCreation", kind: "write" }
  ,commitCoordinationShadowCreation: { method: "commitCoordinationShadowCreation", kind: "write" }
  ,failCoordinationShadowCreation: { method: "failCoordinationShadowCreation", kind: "write" }
  ,readCoordinationShadowDeletionAuthority: { method: "readCoordinationShadowDeletionAuthority", kind: "read" }
  ,readCoordinationShadowRequest: { method: "readCoordinationShadowRequest", kind: "read" }
  ,scheduleCoordinationShadowRequests: { method: "scheduleCoordinationShadowRequests", kind: "write" }
  ,admitCoordinationShadowDelivery: { method: "admitCoordinationShadowDelivery", kind: "write" }
  ,readCoordinationDeliveryShadowOwner: { method: "readCoordinationDeliveryShadowOwner", kind: "read" }
  ,retryRejectedCoordinationEffect: { method: "retryRejectedCoordinationEffect", kind: "write" }
});
