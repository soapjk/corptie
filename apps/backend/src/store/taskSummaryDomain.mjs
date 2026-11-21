import { TaskSummaryRepository } from "./taskSummaryRepository.mjs";

export function createTaskSummaryDomain(store) {
  const repository = new TaskSummaryRepository(store);
  return {
    summaryRunningJobs: () => store.selectAll("SELECT task_id FROM task_summary_jobs WHERE status='running'"),
    summaryMissingJobs: () => store.selectAll(`SELECT tasks.id FROM tasks
      LEFT JOIN task_summary_jobs jobs ON jobs.task_id=tasks.id
      WHERE (jobs.task_id IS NULL OR jobs.status='cancelled') AND tasks.current_session_id IS NOT NULL
        AND COALESCE(tasks.archived,0)=0 AND tasks.lifecycle_state <> 'done'`),
    summaryOutdatedPage: (cursor) => store.selectAll(`SELECT tasks.id FROM tasks
        JOIN task_summary_jobs jobs ON jobs.task_id=tasks.id
        WHERE tasks.id > ? AND COALESCE(tasks.archived,0)=0
          AND tasks.lifecycle_state <> 'done' AND tasks.current_session_id IS NOT NULL
          AND jobs.status IN ('ready','failed') ORDER BY tasks.id LIMIT 64`, [cursor]),
    summaryBlockedJobs: () => store.selectAll(`SELECT task_id FROM task_summary_jobs
      WHERE status='blocked' OR (status='failed' AND error_code IN
        ('BACKGROUND_AGENT_UNAVAILABLE','TASK_SUMMARY_PROVIDER_UNAVAILABLE'))`),
    summaryContextMessages: (sessionId) => store.selectAll(`SELECT id, type, title, substr(text,1,6000) AS text,
      length(text) AS full_length, created_at FROM session_items WHERE session_id=?
      AND type IN ('agentMessage','userMessage')
      ORDER BY created_at DESC, id DESC LIMIT 9`, [sessionId]),
    taskSummaryPendingPage: cursor => store.selectAll(`SELECT task_id, requested_at FROM task_summary_jobs
      WHERE status='dirty' ${cursor ? "AND (requested_at, task_id) > (?, ?)" : ""}
      ORDER BY requested_at, task_id LIMIT 64`, cursor ? [cursor.requested_at, cursor.task_id] : []),
    taskSummaryBasis: (...args) => repository.basis(...args),
    taskSummaryGet: (...args) => repository.get(...args),
    taskSummaryRequest: (...args) => repository.request(...args),
    taskSummaryCancel: (...args) => repository.cancel(...args),
    taskSummaryBlock: (...args) => repository.block(...args),
    taskSummaryComplete: (...args) => repository.complete(...args),
    taskSummaryFail: (...args) => repository.fail(...args),
    taskSummaryClaim: (...args) => repository.claim(...args)
  };
}
