import { assertSessionIdentityInstalled } from "./sessionOwnershipMigration.mjs";

// Ownership moves in the same transaction as the worker records. Audit only
// surviving owners. A retired projection may legitimately have no live route.
export function migrateSessionArtifactOwnership(db) {
  assertSessionIdentityInstalled(db);
  const { ambiguous } = db.prepare(`SELECT COUNT(*) AS ambiguous FROM artifacts a
    WHERE a.visibility='session_private' AND (a.scope<>'session'
      OR EXISTS(SELECT 1 FROM logical_sessions l
        WHERE (l.legacy_session_id=a.bound_session_id
          OR (l.legacy_session_id IS NULL AND l.logical_session_id=a.bound_session_id))
          AND l.project_id IS NOT NULL AND a.project_id IS NOT NULL AND l.project_id<>a.project_id))`).get();
  return { applied: 0, ambiguous };
}
