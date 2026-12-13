export function migrateCanonicalSessionNames({ selectAll, db }) {
  const columns = new Set(selectAll("PRAGMA table_info(logical_sessions)").map(row => row.name));
  // Preserve the title previously shown to the user, including Task and Project chats.
  const chatTitle = columns.has("session_name")
    ? "COALESCE((SELECT NULLIF(session_name,'') FROM logical_sessions WHERE logical_session_id=sessions.id),title)"
    : "title";
  db.run(`UPDATE sessions SET title=CASE
    WHEN session_kind='worker' OR (session_kind='legacy' AND task_id IS NOT NULL)
      THEN COALESCE((SELECT title FROM tasks WHERE id=sessions.task_id),${chatTitle})
    WHEN session_kind='projectChat' OR (session_kind='legacy' AND project_id IS NOT NULL)
      THEN COALESCE((SELECT name || ' · 讨论' FROM projects WHERE id=sessions.project_id),${chatTitle})
    ELSE ${chatTitle} END WHERE deleted_at IS NULL`);
  db.run("DROP INDEX IF EXISTS idx_logical_sessions_session_name");
  db.run("DROP TABLE IF EXISTS session_name_aliases");
  for (const column of ["session_name_key", "session_name", "title"]) {
    if (columns.has(column)) db.run(`ALTER TABLE logical_sessions DROP COLUMN ${column}`);
  }
}

export function migrateSessionProviderBindings({ db }) {
  db.run(
    `UPDATE provider_thread_bindings
     SET binding_id = COALESCE(binding_id, 'binding:' || lower(hex(randomblob(16)))),
         provider_session_id = COALESCE(provider_session_id, provider_thread_id),
         provider_id = COALESCE(
           provider_id,
           (
             SELECT sessions.provider
             FROM logical_sessions
             JOIN sessions ON sessions.id = logical_sessions.logical_session_id
             WHERE logical_sessions.logical_session_id = provider_thread_bindings.logical_session_id
           ),
           'codex-app-server'
         ),
         provider_metadata_json = COALESCE(provider_metadata_json, '{}')
     WHERE binding_id IS NULL
        OR provider_session_id IS NULL
        OR provider_id IS NULL
        OR provider_metadata_json IS NULL`
  );
  db.run(
    `UPDATE provider_thread_bindings
     SET parent_binding_id = (
       SELECT parent.binding_id
       FROM provider_thread_bindings AS parent
       WHERE parent.provider_thread_id = provider_thread_bindings.parent_thread_id
     )
     WHERE parent_thread_id IS NOT NULL AND parent_binding_id IS NULL`
  );
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_thread_bindings_binding_id ON provider_thread_bindings(binding_id)"
  );
  db.run("DROP INDEX IF EXISTS idx_provider_thread_bindings_provider_session");
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_thread_bindings_provider_session
     ON provider_thread_bindings(provider_id, provider_session_id) WHERE state = 'active'`
  );
}

export function migrateWorkspaceTransitionsForDirectoryTargets({ selectAll, db }) {
  const columns = selectAll("PRAGMA table_info(workspace_transitions)");
  const targetWorktree = columns.find((column) => column.name === "target_worktree_id");
  const targetCwd = columns.find((column) => column.name === "target_cwd");
  if (targetCwd && Number(targetWorktree?.notnull) === 0) return;

  db.run(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    CREATE TABLE workspace_transitions_next (
      transition_id TEXT PRIMARY KEY,
      logical_session_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      target_worktree_id TEXT,
      target_cwd TEXT NOT NULL,
      source_routing_version INTEGER NOT NULL,
      last_completed_turn_id TEXT,
      new_thread_id TEXT,
      resume_goal_after_transition INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL CHECK (phase IN (
        'waitingForTurn', 'preflighting', 'forking', 'validatingInstructions',
        'committingRoute', 'committed', 'failed'
      )),
      strategy TEXT NOT NULL DEFAULT 'fork'
        CHECK (strategy IN ('fork', 'handoff', 'settingsUpdate')),
      error_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE CASCADE,
      FOREIGN KEY (source_thread_id) REFERENCES provider_thread_bindings(provider_thread_id) ON DELETE RESTRICT,
      FOREIGN KEY (target_worktree_id) REFERENCES git_worktrees(worktree_id) ON DELETE RESTRICT
    );
    INSERT INTO workspace_transitions_next (
      transition_id, logical_session_id, source_thread_id, target_worktree_id, target_cwd,
      source_routing_version, last_completed_turn_id, new_thread_id,
      resume_goal_after_transition, phase, strategy,
      error_json, created_at, updated_at
    )
    SELECT transition_id, logical_session_id, source_thread_id, target_worktree_id,
           COALESCE(
             (SELECT canonical_path FROM git_worktrees WHERE worktree_id = target_worktree_id),
             (SELECT path FROM git_worktrees WHERE worktree_id = target_worktree_id),
             (SELECT bound_cwd FROM provider_thread_bindings WHERE provider_thread_id = source_thread_id)
           ),
           source_routing_version, last_completed_turn_id, new_thread_id, 0, phase, strategy,
           error_json, created_at, updated_at
    FROM workspace_transitions;
    DROP TABLE workspace_transitions;
    ALTER TABLE workspace_transitions_next RENAME TO workspace_transitions;
    CREATE INDEX idx_workspace_transitions_session
    ON workspace_transitions(logical_session_id, created_at DESC);
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}
