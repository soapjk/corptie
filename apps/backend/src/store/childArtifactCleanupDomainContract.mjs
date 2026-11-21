export const childArtifactCleanupDomainOperations = Object.freeze(Object.fromEntries([
  ["readChildArtifactCleanupPending", "read"], ["readChildArtifactCleanupPage", "read"],
  ["readChildArtifactCleanupFiles", "read"], ["stageChildArtifactCleanup", "write"],
  ["collectChildArtifactCleanup", "write"], ["claimChildArtifactCleanupFile", "write"],
  ["finishChildArtifactCleanupFile", "write"], ["recordChildArtifactCleanupFailure", "write"]
].map(([method, kind]) => [method, Object.freeze({ method, kind })])));
