import { inspectSessionOwners } from "./sessionOwnershipMigration.mjs";
import { migrateSessionArtifactOwnership } from "./sessionArtifactOwnershipMigration.mjs";
import { migrateSessionArtifactPublishReceipts } from "./sessionArtifactPublishMigration.mjs";

export function inspectSessionOwnershipCutover(db) {
  const owners = inspectSessionOwners(db);
  const pendingArtifacts = [
    { table: "artifacts", count: migrateSessionArtifactOwnership(db).ambiguous },
    { table: "artifact_worker_publish_operations", count: migrateSessionArtifactPublishReceipts(db).ambiguous }
  ];
  const violations = db.prepare("PRAGMA foreign_key_check").all();
  return { ...owners, pendingArtifacts, violations, ready: !violations.length &&
    !owners.missingSessions.length && !owners.pendingParents.length &&
    [...owners.missingMessages, ...pendingArtifacts].every(row => !row.count) };
}

// Old maintenance callers may still ask to seal a store. The obsolete tables
// have been removed by v49. Do not install any parallel activation state.
export function sealLegacyTaskWrites(db) {
  const audit = inspectSessionOwnershipCutover(db);
  if (!audit.ready) throw new Error("SESSION_OWNERSHIP_ADJUDICATION_REQUIRED");
  return audit;
}
