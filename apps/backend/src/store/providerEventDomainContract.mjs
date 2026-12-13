const reads = ["readUnfinishedProviderTurnPage", "readProviderEventBinding", "readProviderIngressContext", "readProviderTurnContext", "readProviderWorkspaceContext", "readPendingProviderOutboxPage", "readProviderEventReceipt"];
const writes = ["ingestProviderEvent", "ingestProviderObservation", "saveProviderToolResults", "acknowledgeProviderOutbox", "markProviderIngressDegraded"];
export const providerEventDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));

export function providerExecutionIdentity(entry) {
  return Object.fromEntries(["sessionId", "bindingId", "turnId", "routingVersion", "providerId", "providerSessionId"]
    .map(key => [key, entry[key]]));
}
