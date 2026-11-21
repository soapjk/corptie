const reads = ["readPendingProviderTerminalEffects", "readProviderTerminalEffectContext"];
const writes = ["settleTaskSessionExecution", "settleTaskWorkspaceContinuation", "reconcileTaskExecutionPage", "claimProviderTerminalEffect", "settleProviderTerminalEffect", "recoverProviderTerminalEffects"];
export const providerTerminalDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
