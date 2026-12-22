import { readWorkerSession } from "./repositories/sessionOwnershipRepository.mjs";

// Summary and request executors have their own routes. Only their explicitly
// delegated main Session participates in the worker hierarchy. Deletion and
// archive visibility depend on the caller (recovery also reads retired rows).
export function ordinaryWorker(alias = "t") {
  return `${alias}.session_kind='worker'
    AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=${alias}.logical_session_id)
    AND NOT EXISTS (SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=${alias}.logical_session_id)`;
}

export function workerIncludingDeleted(store, workerSessionId) {
  return readWorkerSession(store.selectOne.bind(store), workerSessionId, { includeDeleted: true });
}
