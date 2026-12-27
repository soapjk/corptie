import { visibleItem } from "./memoryMessageSources.mjs";
import { TaskSummaryRepository } from "./taskSummaryRepository.mjs";
import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";

const eligible = `${primaryWorker} AND t.creation_state='ready' AND t.archived=0
  AND t.deleted_at IS NULL AND t.deletion_status IS NULL AND t.lifecycle_state <> 'done'`;

export function createTaskSummaryDomain(store) {
  const repository = new TaskSummaryRepository(store);
  return {
    summaryRunningJobs: () => store.selectAll("SELECT worker_session_id FROM session_summary_jobs WHERE status='running'"),
    summaryMissingJobs: () => store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t
      JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id AND s.deleted_at IS NULL
      LEFT JOIN session_summary_jobs jobs ON jobs.worker_session_id=t.logical_session_id
      WHERE ${eligible} AND (jobs.worker_session_id IS NULL OR jobs.status='cancelled')`),
    summaryOutdatedPage: (cursor) => store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t
      JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id AND s.deleted_at IS NULL
      JOIN session_summary_jobs jobs ON jobs.worker_session_id=t.logical_session_id
      WHERE ${eligible} AND t.logical_session_id > ? AND jobs.status IN ('ready','failed')
      ORDER BY t.logical_session_id LIMIT 64`, [cursor]),
    summaryBlockedJobs: () => store.selectAll(`SELECT worker_session_id FROM session_summary_jobs
      WHERE status='blocked' OR (status='failed' AND error_code IN
        ('BACKGROUND_AGENT_UNAVAILABLE','TASK_SUMMARY_PROVIDER_UNAVAILABLE'))`),
    summaryContextMessages: (sessionId) => store.selectAll(`SELECT id, type, title, substr(text,1,6000) AS text,
      length(text) AS full_length, created_at FROM session_items i WHERE session_id=? AND ${visibleItem}
      ORDER BY created_at DESC, id DESC LIMIT 9`, [sessionId]),
    workerSessionSummaryPendingPage: cursor => store.selectAll(`SELECT worker_session_id, requested_at FROM session_summary_jobs
      WHERE status='dirty' ${cursor ? "AND (requested_at, worker_session_id) > (?, ?)" : ""}
      ORDER BY requested_at, worker_session_id LIMIT 64`, cursor ? [cursor.requested_at, cursor.worker_session_id] : []),
    workerSessionSummaryBasis: (...args) => repository.basis(...args),
    workerSessionSummaryGet: (...args) => repository.get(...args),
    workerSessionSummaryRequest: (...args) => repository.request(...args),
    workerSessionSummaryCancel: (...args) => repository.cancel(...args),
    workerSessionSummaryBlock: (...args) => repository.block(...args),
    workerSessionSummaryComplete: (...args) => repository.complete(...args),
    workerSessionSummaryFail: (...args) => repository.fail(...args),
    workerSessionSummaryClaim: (...args) => repository.claim(...args)
  };
}
