export function createCodeTaskObservabilityRecords(store) {
  return {
    erasurePage(sessionId) {
      return store.selectAll("SELECT turn_execution_id FROM session_erasure_observations WHERE session_id=? LIMIT 100", [sessionId]);
    },

    finishErasure(sessionId, turn_execution_id) {
      return store.db.run("DELETE FROM session_erasure_observations WHERE session_id=? AND turn_execution_id=?", [sessionId, turn_execution_id]);
    },

    fingerprint(observationId) {
      return store.selectOne("SELECT canonical_fingerprint FROM observation_correlation_index WHERE observation_id=?", [observationId]);
    },

    saveSummary({ turnExecutionId, logicalSessionId, turnId, workerSessionId, projectId, repositoryId, worktreeId, finalized, endedAt, analysisVersion, summaryHash, summaryJson, computedAt }) {
      return store.db.run(`INSERT INTO observation_turn_summaries (
        turn_execution_id,logical_session_id,turn_id,worker_session_id,project_id,repository_id,worktree_id,
        finalized,ended_at,analysis_version,summary_hash,summary_json,computed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(turn_execution_id) DO UPDATE SET finalized=excluded.finalized,ended_at=excluded.ended_at,
        analysis_version=excluded.analysis_version,summary_hash=excluded.summary_hash,summary_json=excluded.summary_json,
        computed_at=excluded.computed_at`, [turnExecutionId, logicalSessionId, turnId, workerSessionId, projectId, repositoryId, worktreeId, finalized, endedAt, analysisVersion, summaryHash, summaryJson, computedAt]);
    },

    settleExecution(projectionState, status, now, executionId) {
      return store.db.run("UPDATE observation_turn_executions SET projection_state=?, status=?, updated_at=? WHERE turn_execution_id=?", [projectionState, status, now, executionId]);
    },

    summaryById(turnExecutionId) {
      return store.selectOne("SELECT summary_json FROM observation_turn_summaries WHERE turn_execution_id=?", [turnExecutionId]);
    },

    summaryForTurn(logicalSessionId) {
      return store.selectOne(`SELECT s.summary_json,e.* FROM observation_turn_summaries s JOIN observation_turn_executions e
       ON e.turn_execution_id=s.turn_execution_id WHERE e.logical_session_id=?
       ORDER BY COALESCE(s.ended_at,s.computed_at) DESC,e.turn_execution_id DESC LIMIT 1`, [logicalSessionId]);
    },

    executions(logicalSessionId, turnId) {
      return store.selectAll("SELECT * FROM observation_turn_executions WHERE logical_session_id=? AND turn_id=? ORDER BY created_at,turn_execution_id", [logicalSessionId, turnId]);
    },

    latestExecution(logicalSessionId, turnId) {
      return store.selectOne(`SELECT * FROM observation_turn_executions WHERE logical_session_id=? AND turn_id=?
       ORDER BY created_at DESC,turn_execution_id DESC LIMIT 1`, [logicalSessionId, turnId]);
    },

    correlations(turnExecutionId) {
      return store.selectAll(`SELECT observation_id AS observationId,operation_kind AS operationKind,operation_id AS operationId,run_id AS runId
       FROM observation_correlation_index WHERE turn_execution_id=? ORDER BY observed_at_unix_nano,producer_sequence,observation_id`, [turnExecutionId]);
    },

    expiredSummaries(cutoff, maxCleanupEntries) {
      return store.selectAll("SELECT turn_execution_id FROM observation_turn_summaries WHERE computed_at<? ORDER BY computed_at LIMIT ?", [cutoff, maxCleanupEntries]);
    },

    deleteSummary(turn_execution_id) {
      return store.db.run("DELETE FROM observation_turn_summaries WHERE turn_execution_id=?", [turn_execution_id]);
    },

    migrationState() {
      return store.selectOne("SELECT state FROM observation_schema_migrations WHERE migration_id='code_task_observability_v4'");
    },

    cutoverProof(turnExecutionId) {
      return store.selectOne(`SELECT e.turn_execution_id FROM observation_turn_executions e
       JOIN observation_turn_summaries s ON s.turn_execution_id=e.turn_execution_id
       JOIN observation_correlation_index c ON c.turn_execution_id=e.turn_execution_id
       WHERE e.turn_execution_id=? AND s.finalized=1 AND c.producer='provider_event_ingestion' LIMIT 1`, [turnExecutionId]);
    },

    beginCutover() {
      return store.db.run("BEGIN IMMEDIATE");
    },

    dropTimeSummaries() {
      return store.db.run("DROP TABLE IF EXISTS turn_time_summaries");
    },

    dropTraceRuns() {
      return store.db.run("DROP TABLE IF EXISTS turn_trace_runs");
    },

    completeMigration(turnExecutionId, timestamp, updatedAt) {
      return store.db.run(`UPDATE observation_schema_migrations SET state='completed',proof_turn_execution_id=?,completed_at=?,updated_at=?
         WHERE migration_id='code_task_observability_v4'`, [turnExecutionId, timestamp, updatedAt]);
    },

    logCutover(auditId, migrationId, event, turnExecutionId, createdAt) {
      return store.db.run(`INSERT INTO observation_migration_audit (audit_id,migration_id,event,turn_execution_id,created_at)
         VALUES (?,?,?,?,?)`, [auditId, migrationId, event, turnExecutionId, createdAt]);
    },

    commitCutover() {
      return store.db.run("COMMIT");
    },

    rollbackCutover() {
      return store.db.run("ROLLBACK");
    },

    schemaExists() {
      return store.selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_schema_migrations'");
    },

    migrationExists() {
      return store.selectOne("SELECT 1 FROM observation_schema_migrations WHERE migration_id='code_task_observability_v4'");
    },

    createSchema() {
      return store.db.run(`
      CREATE TABLE IF NOT EXISTS observation_turn_executions (
        turn_execution_id TEXT PRIMARY KEY, logical_session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        project_id TEXT, worker_session_id TEXT, provider_binding_id TEXT NOT NULL, binding_generation INTEGER NOT NULL,
        repository_id TEXT, worktree_id TEXT, source_commit_oid TEXT, source_tree_oid TEXT,
        status TEXT NOT NULL DEFAULT 'running', projection_state TEXT NOT NULL DEFAULT 'partial',
        observation_count INTEGER NOT NULL DEFAULT 0, dropped_event_count INTEGER NOT NULL DEFAULT 0,
        dropped_reasons_json TEXT NOT NULL DEFAULT '{}', raw_manifest_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(logical_session_id,provider_binding_id,binding_generation,turn_id,turn_execution_id)
      );
      CREATE TRIGGER IF NOT EXISTS prevent_erased_observation_execution BEFORE INSERT ON observation_turn_executions
        WHEN EXISTS(SELECT 1 FROM erased_session_ids WHERE id=NEW.logical_session_id)
        BEGIN SELECT RAISE(ABORT,'SESSION_PERMANENTLY_DELETED'); END;
      CREATE INDEX IF NOT EXISTS idx_observation_execution_session_turn
        ON observation_turn_executions(logical_session_id,turn_id,created_at);
      CREATE TABLE IF NOT EXISTS observation_correlation_index (
        observation_id TEXT PRIMARY KEY, turn_execution_id TEXT NOT NULL, logical_session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, producer TEXT NOT NULL, producer_sequence INTEGER NOT NULL,
        observed_at_unix_nano TEXT NOT NULL, operation_kind TEXT, operation_id TEXT, run_id TEXT,
        canonical_fingerprint TEXT NOT NULL, raw_offset INTEGER NOT NULL, raw_length INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(turn_execution_id) REFERENCES observation_turn_executions(turn_execution_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_observation_correlation_turn
        ON observation_correlation_index(turn_execution_id,observed_at_unix_nano,producer_sequence,observation_id);
      CREATE TABLE IF NOT EXISTS observation_turn_summaries (
        turn_execution_id TEXT PRIMARY KEY, logical_session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        worker_session_id TEXT, project_id TEXT, repository_id TEXT, worktree_id TEXT, finalized INTEGER NOT NULL,
        ended_at TEXT, analysis_version TEXT NOT NULL, summary_hash TEXT NOT NULL, summary_json TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        FOREIGN KEY(turn_execution_id) REFERENCES observation_turn_executions(turn_execution_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_observation_summaries_expiry
        ON observation_turn_summaries(computed_at, turn_execution_id);
      CREATE INDEX IF NOT EXISTS idx_observation_summary_session ON observation_turn_summaries(logical_session_id,ended_at);
      CREATE INDEX IF NOT EXISTS idx_observation_summary_task ON observation_turn_summaries(worker_session_id,ended_at);
      CREATE TABLE IF NOT EXISTS observation_schema_migrations (
        migration_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('ready','completed')),
        proof_turn_execution_id TEXT, started_at TEXT NOT NULL, completed_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observation_migration_audit (
        audit_id TEXT PRIMARY KEY, migration_id TEXT NOT NULL, event TEXT NOT NULL,
        turn_execution_id TEXT, created_at TEXT NOT NULL
      );
      `);
    },

    startMigration(startedAt, updatedAt) {
      return store.db.run(`INSERT INTO observation_schema_migrations (migration_id,state,started_at,updated_at)
         VALUES ('code_task_observability_v4','ready',?,?) ON CONFLICT(migration_id) DO NOTHING`, [startedAt, updatedAt]);
    },

    logMigration(createdAt) {
      return store.db.run(`INSERT INTO observation_migration_audit (audit_id,migration_id,event,created_at)
         VALUES ('code-task-observability-v4-ready','code_task_observability_v4','new_path_ready',?)
         ON CONFLICT(audit_id) DO NOTHING`, [createdAt]);
    },

    execution(turnExecutionId) {
      return store.selectOne("SELECT * FROM observation_turn_executions WHERE turn_execution_id=?", [turnExecutionId]);
    },

    insertExecution({ turnExecutionId, logicalSessionId, turnId, projectId, workerSessionId, providerBindingId, bindingGeneration, repositoryId, worktreeId, sourceCommitOid, sourceTreeOid, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO observation_turn_executions (
        turn_execution_id,logical_session_id,turn_id,project_id,worker_session_id,provider_binding_id,binding_generation,
        repository_id,worktree_id,source_commit_oid,source_tree_oid,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [turnExecutionId, logicalSessionId, turnId, projectId, workerSessionId, providerBindingId, bindingGeneration, repositoryId, worktreeId, sourceCommitOid, sourceTreeOid, createdAt, updatedAt]);
    },

    dropReasons(turnExecutionId) {
      return store.selectOne("SELECT dropped_reasons_json FROM observation_turn_executions WHERE turn_execution_id=?", [turnExecutionId]);
    },

    recordDrops(count, reasons, nowIso, turnExecutionId) {
      return store.db.run("UPDATE observation_turn_executions SET dropped_event_count=dropped_event_count+?,dropped_reasons_json=?,updated_at=? WHERE turn_execution_id=?", [count, reasons, nowIso, turnExecutionId]);
    },

    indexCorrelation({ observationId, turnExecutionId, logicalSessionId, turnId, producer, producerSequence, observedAtUnixNano, operationKind, operationId, runId, canonicalFingerprint, rawOffset, rawLength, createdAt }) {
      return store.db.run(`INSERT INTO observation_correlation_index (
              observation_id,turn_execution_id,logical_session_id,turn_id,producer,producer_sequence,observed_at_unix_nano,
              operation_kind,operation_id,run_id,canonical_fingerprint,raw_offset,raw_length,created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [observationId, turnExecutionId, logicalSessionId, turnId, producer, producerSequence, observedAtUnixNano, operationKind, operationId, runId, canonicalFingerprint, rawOffset, rawLength, createdAt]);
    },

    updateExecution(manifest, updatedAt, executionId) {
      return store.db.run(`UPDATE observation_turn_executions SET observation_count=observation_count+1, raw_manifest_json=?, updated_at=?
             WHERE turn_execution_id=?`, [manifest, updatedAt, executionId]);
    },

    summaryPage(logical_session_id, turn_execution_id) {
      return store.selectOne(`SELECT summary_json FROM observation_turn_summaries WHERE logical_session_id=? AND turn_execution_id<>?
       ORDER BY COALESCE(ended_at,computed_at) DESC LIMIT 1`, [logical_session_id, turn_execution_id]);
    }
  };
}
