import { activeWorkerSessionSQL } from "../workerSessionScope.mjs";
// Query operations use the Store-owned connection; this module opens no database.
export class StateSyncRepository {
  constructor({ selectOne, selectAll }) {
    this.selectOne = selectOne;
    this.selectAll = selectAll;
  }

  stateRevision() {
    return Number(this.selectOne(
      "SELECT revision FROM state_sync_clock WHERE singleton = 1"
    )?.revision ?? 0);
  }

  stateChangesAfter(revision) {
    return this.selectAll(
      `SELECT revision, entity_type, entity_id, operation, changed_at
       FROM state_change_log WHERE revision > ? ORDER BY revision ASC`,
      [Number(revision) || 0]
    ).map((row) => ({
      revision: Number(row.revision),
      entityType: row.entity_type,
      entityId: row.entity_id,
      operation: row.operation,
      changedAt: row.changed_at
    }));
  }

  oldestStateChangeRevision() {
    const row = this.selectOne("SELECT MIN(revision) AS revision FROM state_change_log");
    return row?.revision == null ? this.stateRevision() : Number(row.revision);
  }

  stateConsistencyIssues() {
    return this.selectAll(`
      WITH workers AS (
        SELECT l.logical_session_id,l.legacy_session_id,l.project_id
        FROM logical_sessions l WHERE ${activeWorkerSessionSQL}
      )
      SELECT 'worker_session_project_missing' AS code, s.id AS entity_id, l.logical_session_id AS reference_id
      FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
      WHERE s.deleted_at IS NULL AND s.session_kind='worker' AND COALESCE(TRIM(s.project_id),'')=''
      UNION ALL
      SELECT 'worker_session_owner_missing', s.id, s.project_id
      FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id AND l.deleted_at IS NULL
      WHERE s.deleted_at IS NULL AND s.session_kind='worker' AND l.session_kind IS NOT 'worker'
      UNION ALL
      SELECT 'worker_session_projection_missing', w.logical_session_id, w.legacy_session_id
      FROM workers w LEFT JOIN sessions s ON s.id=w.legacy_session_id AND s.deleted_at IS NULL
      WHERE w.legacy_session_id IS NOT NULL AND s.id IS NULL
      UNION ALL
      SELECT 'worker_session_binding_mismatch', w.logical_session_id, w.legacy_session_id
      FROM workers w JOIN sessions s ON s.id=w.legacy_session_id
      WHERE s.session_kind IS NOT 'worker' OR s.project_id IS NOT w.project_id
      UNION ALL
      SELECT 'memory_session_association_mismatch', m.id, m.worker_session_id
      FROM memories m LEFT JOIN workers w ON w.logical_session_id=m.worker_session_id
      WHERE m.owner_type='workerSession' AND (w.logical_session_id IS NULL OR m.worker_session_id IS NOT m.owner_id)
      UNION ALL
      SELECT 'memory_source_session_binding_mismatch', m.id, m.source_session_id
      FROM memories m LEFT JOIN sessions s ON s.id=m.source_session_id
      LEFT JOIN workers w ON w.logical_session_id=m.worker_session_id
      WHERE m.worker_session_id IS NOT NULL AND m.source_session_id IS NOT NULL
        AND (s.id IS NULL OR s.id IS NOT w.legacy_session_id OR s.project_id IS NOT w.project_id)
      UNION ALL
      SELECT 'integration_conflict_worker_session_missing', r.id, r.conflict_worker_session_id
      FROM repository_integration_runs r LEFT JOIN workers w ON w.logical_session_id=r.conflict_worker_session_id
      WHERE r.conflict_worker_session_id IS NOT NULL AND w.logical_session_id IS NULL
      UNION ALL
      SELECT 'integration_conflict_session_missing', r.id, r.conflict_session_id
      FROM repository_integration_runs r LEFT JOIN sessions s ON s.id=r.conflict_session_id
      WHERE r.conflict_session_id IS NOT NULL AND s.id IS NULL
      UNION ALL
      SELECT 'integration_conflict_binding_mismatch', r.id, r.conflict_session_id
      FROM repository_integration_runs r JOIN sessions s ON s.id=r.conflict_session_id
      LEFT JOIN workers w ON w.logical_session_id=r.conflict_worker_session_id
      WHERE s.id IS NOT w.legacy_session_id
    `).map((row) => ({
      code: row.code,
      entityId: row.entity_id,
      referenceId: row.reference_id
    }));
  }
}
