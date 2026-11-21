export const taskCompletionDomainOperations=Object.freeze({
authorizeTaskCompletionPreparation:Object.freeze({method:"authorizeTaskCompletionPreparation",kind:"write"}),
issueTaskCompletionUserIntent:Object.freeze({method:"issueTaskCompletionUserIntent",kind:"write"}),
completeTaskFromUserIntent:Object.freeze({method:"completeTaskFromUserIntent",kind:"write"}),
completeTaskFromSessionIntent:Object.freeze({method:"completeTaskFromSessionIntent",kind:"write"}),
readTaskCompletionAudit:Object.freeze({method:"readTaskCompletionAudit",kind:"read"}),
readTaskCompletionAuditOperation:Object.freeze({method:"readTaskCompletionAuditOperation",kind:"read"}),
rejectTaskCompletionNonDirectAttempt:Object.freeze({method:"rejectTaskCompletionNonDirectAttempt",kind:"write"}),
});
