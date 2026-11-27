const reads=['readTimelineChangeScope','readClientResourceProjects','readClientResourceList','readClientResourceDetail','readClientMemorySourceSession','readClientTimelineRevisions','readClientTimelineEvents','getProviderModelUsage','readClientDatabaseQueryMetrics','readClientInventoryPage','readClientInventorySnapshot','readClientSessionWorkspaceInventory','readClientBindingSnapshot','readClientArtifactRevision','readClientStateRevision','readClientStateDiagnostics','readClientControlPlaneSnapshot','readClientControlPlaneChanges','readClientControlPlaneEntity','readClientTaskProjection','readClientReadinessSnapshots','readClientSessionList','readClientSessionPage','readClientGatewaySessionDescription','readClientGatewayWorkspaceCandidates','readClientStoredSessionDetail'];
export const clientProjectionDomainOperations=Object.freeze(Object.fromEntries([
 ...reads.map(method=>[method,Object.freeze({method,kind:'read'})]),
 ['prepareStartupSessionInventory',Object.freeze({method:'prepareStartupSessionInventory',kind:'write'})],
 ['touchClientProviderReadiness',Object.freeze({method:'touchClientProviderReadiness',kind:'write'})]
]));
