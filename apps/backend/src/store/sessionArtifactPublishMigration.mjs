import { assertSessionIdentityInstalled } from "./sessionOwnershipMigration.mjs";

// The original fingerprint is part of the receipt. Audit it in place, without
// synthesizing an extra receipt, replaying a publication or reviving a grant.
export function migrateSessionArtifactPublishReceipts(db) {
  assertSessionIdentityInstalled(db);
  const { ambiguous } = db.prepare(`SELECT COUNT(*) AS ambiguous FROM artifact_worker_publish_operations p
    LEFT JOIN logical_sessions l ON l.logical_session_id=p.worker_session_id
    LEFT JOIN artifact_references r ON r.reference_id=p.reference_id
    WHERE l.session_kind IS NOT 'worker' OR p.project_id IS NOT l.project_id
      OR r.artifact_id IS NOT p.artifact_id OR r.project_id IS NOT p.project_id`).get();
  return { applied: 0, ambiguous };
}
