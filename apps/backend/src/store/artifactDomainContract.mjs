export const artifactDatabaseMethods = Object.freeze({
  context: "read", list: "read", listForTask: "read", listForSession: "read",
  prepareTaskCreationReference: "read", taskDisposalPlanDatabase: "read", commitTaskDisposalDatabase: "write", indexForSession: "read", present: "read",
  verifyRepositoryPromotion: "read", documentLocatorDatabase: "read", evidenceDatabase: "read", search: "read", createReference: "write", createPreparedTaskReference: "write",
  revokeReference: "write", setVersionKept: "write", updateMetadata: "write",
  restoreArtifact: "write", supersede: "write", revokeArtifact: "write", acknowledgePendingReference: "write"
});
export const artifactDomainOperations = Object.freeze(Object.fromEntries([...Object.entries(artifactDatabaseMethods)
  .map(([name, kind]) => { const method = `artifact${name[0].toUpperCase()}${name.slice(1)}`; return [method, Object.freeze({ method, kind })]; }),
  ...[["readPendingArtifactSearchBodies", "read"], ["appendArtifactSearchBody", "write"], ["admitArtifactFileEffect", "write"], ["completeArtifactBackupEffect", "write"], ["readArtifactExistingPromotionPlan", "read"], ["commitArtifactExistingPromotion", "write"], ["readArtifactBackupScope", "read"], ["readArtifactBackupPage", "read"], ["recordArtifactBackupReceipt", "write"],
    ["prepareArtifactRestoreEntry", "write"], ["commitArtifactRestoreEntry", "write"], ["readArtifactChildDeliveryPlan", "read"], ["commitArtifactChildDelivery", "write"],
    ...["readArtifactStorageMigrationPage", "readArtifactMaintenancePage", "readArtifactIncompleteContentPage", "readArtifactStartupMaintenanceState"].map(method => [method, "read"]),
    ...["commitArtifactSearchBody", "markArtifactMaintenanceComplete", "recoverArtifactContentOperation", "claimArtifactOrphan"].map(method => [method, "write"]),
    ["recordArtifactSearchUsage", "write"], ["readArtifactPatchPlan", "read"], ["prepareArtifactPatch", "write"], ["prepareArtifactStorageMigration", "write"], ["prepareArtifactVisibility", "write"], ["readArtifactIntegrityVersions", "read"], ["readArtifactMessageImage", "read"], ["drainArtifactIndexJobs", "write"],
    ...["Download", "Export", "Materialize", "Promotion", "LocalFile"].map(name => [`readArtifact${name}Plan`, "read"]),
    ...["Download", "Export", "Materialize", "Promotion"].map(name => [`commitArtifact${name}`, "write"]),
    ["prepareArtifactCreate", "write"], ["prepareArtifactOwnership", "write"], ["prepareArtifactRetiredRelocation", "write"], ["prepareArtifactPublish", "write"], ["prepareArtifactPublishAndRepin", "write"], ["commitArtifactMutation", "write"], ["readArtifactMutation", "read"], ["prepareArtifactPage", "write"], ["commitArtifactPage", "write"], ["cancelArtifactPage", "write"], ["reconcileArtifactReadReservations", "write"], ["commitArtifactEvidence", "write"]]
    .map(([method, kind]) => [method, Object.freeze({method, kind})])
]));
