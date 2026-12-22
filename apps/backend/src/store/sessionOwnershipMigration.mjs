// Offline diagnostics only. The versioned writer is the sole owner of the
// migration. In particular, never reinstall a legacy resolution table here.
export function assertSessionIdentityInstalled(db) {
  if (db.prepare("PRAGMA user_version").get().user_version < 49 ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('tasks','task_presentation','legacy_session_resolution')").get() ||
      !db.prepare("SELECT 1 FROM pragma_table_info('logical_sessions') WHERE name='source_worker_session_id'").get())
    throw new Error("SESSION_IDENTITY_VERSIONED_UPGRADE_REQUIRED");
}

export function inspectSessionOwners(db) {
  assertSessionIdentityInstalled(db);
  const missingSessions = db.prepare(`SELECT s.id FROM sessions s LEFT JOIN logical_sessions l
    ON l.legacy_session_id=s.id WHERE l.logical_session_id IS NULL OR l.session_kind IS NOT s.session_kind
      OR l.project_id IS NOT s.project_id`).all();
  const pendingParents = db.prepare(`SELECT l.logical_session_id FROM logical_sessions l
    LEFT JOIN logical_sessions p ON p.logical_session_id=l.parent_logical_session_id
    WHERE l.parent_logical_session_id IS NOT NULL AND (p.logical_session_id IS NULL
      OR l.session_kind<>'worker' OR p.session_kind<>'worker' OR l.project_id IS NOT p.project_id
      OR EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=p.logical_session_id)
      OR EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=p.logical_session_id))`).all();
  const missingMessages = ["session_items","session_events"].map(table => ({ table,
    count: db.prepare(`SELECT COUNT(*) AS count FROM ${table} r JOIN logical_sessions l
      ON l.legacy_session_id=r.session_id WHERE r.logical_session_id IS NOT l.logical_session_id`).get().count }));
  return { missingSessions, pendingParents, missingMessages };
}

// Retained for callers of the former stopped-writer maintenance entry point.
// A v48 database must go through backup and the all-or-nothing versioned step.
export function migrateSessionOwnership(db) {
  const { missingSessions, pendingParents } = inspectSessionOwners(db);
  return { applied: 0, ambiguous: missingSessions.length + pendingParents.length };
}
