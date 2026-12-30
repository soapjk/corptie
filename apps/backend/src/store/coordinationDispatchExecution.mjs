import { ordinaryWorker, workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import { dispatchPaused, effectiveRequest } from "./coordinationReassignment.mjs";
import { requireAccess } from "../domain/sessionAuthorization.mjs";
import { readDispatchRequest } from "./storedDispatchRequest.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createCoordinationDispatchExecution(store, dispatch) {
  function prepare(id) {
    let row = dispatch.get(id);
    if (!row || !["accepted", "preparing", "waiting_workspace"].includes(row.status)) return null;
    if (dispatchPaused(dispatch,row)) return null;
    const { metadata, scope } = dispatch.sourceContext(row), request = effectiveRequest(readDispatchRequest(row));
    const runtime = JSON.parse(row.runtime_json);
    const review = runtime.nativeRevision;
    if (review) {
      const child = store.getLogicalSession(review.childId);
      const agent = store.getLogicalSession(review.metadata.sessionId);
      if (request.action !== "send" || request.workerSessionId !== review.childId || row.target_worker_session_id !== review.childId ||
          scope.logical.activeBinding.bindingId !== review.parentBindingId || child?.activeBinding?.bindingId !== review.bindingId ||
          child.activeBinding.state !== "active" || child.archived || child.transitionState ||
          agent?.activeBinding?.bindingId !== review.metadata.providerBindingId || row.executor_session_id !== review.metadata.sessionId ||
          dispatch.dispatchScope(review.metadata).scope.logicalSessionId !== scope.logicalSessionId) fail("CHILD_REVIEW_CHANGED");
    }
    const canonical = !row.target_worker_session_id && dispatch.pendingCreation(row.parent_worker_session_id, row.source_role_id, request, runtime);
    if (canonical && canonical.dispatch_id !== id) { dispatch.retireDuplicateCreation(row, canonical, request); return null; }
    if (request.action === "request_reclamation") {
      const child = workerIncludingDeleted(store, row.target_worker_session_id);
      requireAccess(scope,"manage_descendant",child,store);
      if (child.deletion_status === "deleted") {
        dispatch.update(id, {status:"completed", error_code:null, error_message:null});
        return null;
      }
      return {row,request,mode:"reclamation",scope};
    }
    // Revalidate after waiting for a sibling or workspace creation, without
    // emitting a new progress event for an unchanged preparation.
    if (row.status !== "preparing" || row.error_code !== null || row.error_message !== null) {
      dispatch.update(id, { status: "preparing", error_code: null, error_message: null });
      row = dispatch.get(id);
    }
    return { row, metadata, request, runtime, scope, ownerId: metadata.sessionId,
      creationAttempt: (request.action === "create" || request.reassignment) ? dispatch.creationAttempt(row,request) : null,
      mode: row.target_worker_session_id ? "send" : "create" };
  }
  return {
    prepareCoordinationDispatchExecution(id) {
      const prepared = prepare(id);
      if (!prepared) return null;
      const { scope, ...result } = prepared;
      result.expectedSourceBindingId = scope.logical.activeBinding.bindingId;
      return result;
    },
    commitCoordinationDispatchExecution(id, { expectedSourceBindingId, targetWorkerSessionId = null } = {}) {
      const prepared = prepare(id);
      if (!prepared) return dispatch.get(id);
      let { row } = prepared;
      const { request, scope } = prepared;
      if (!expectedSourceBindingId || expectedSourceBindingId !== scope.logical.activeBinding.bindingId) fail("STALE_SESSION_ROUTE");
      if (prepared.mode === "reclamation") return dispatch.handoffReclamation(row);
      if (!row.target_worker_session_id) {
        if (!targetWorkerSessionId) fail("COORDINATION_CREATED_TASK_REQUIRED");
        const child = store.getWorkerSession(targetWorkerSessionId);
        dispatch.collaboration.assertDirectChild(scope, child);
        const key = prepared.creationAttempt?.key ?? `coordination:${id}`;
        if (child.created_by_session_id !== scope.logicalSessionId || child.idempotency_key !== key)
          fail("COORDINATION_TARGET_CHANGED");
        if (request.closeoutMode === "host_on_result") {
          store.db.run(`UPDATE logical_sessions AS t SET auto_reclaim_on_completion=1 WHERE t.logical_session_id=? AND ${ordinaryWorker()}
            AND NOT EXISTS (SELECT 1 FROM child_reclaim_setting_changes WHERE worker_session_id=?)`, [targetWorkerSessionId,targetWorkerSessionId]);
        }
        dispatch.update(id, { target_worker_session_id: targetWorkerSessionId });
        row = dispatch.get(id);
      } else if (targetWorkerSessionId && targetWorkerSessionId !== row.target_worker_session_id) fail("COORDINATION_TARGET_CHANGED");
      dispatch.deliverChildInstruction(scope, row, request);
      return dispatch.get(id);
    },
    failCoordinationDispatchExecution(id, error = {}) {
      const row = dispatch.get(id);
      // An uncertain commit may already have handed the instruction to its
      // mailbox. Do not relabel or recreate that accepted operation.
      if (!row || row.operation_id || !["accepted", "preparing", "waiting_workspace"].includes(row.status)) return row;
      if (error.outcome === "unknown" || error.committed === true) {
        dispatch.update(id, { status: "unknown", error_code: "COORDINATION_OUTCOME_UNCERTAIN",
          error_message: "操作结果尚未确认；请读取原始回执，不会自动重发。" });
      } else {
        const waiting = ["TASK_HIERARCHY_BUSY","REPOSITORY_BUSY","GIT_OPERATION_IN_PROGRESS","REPOSITORY_COMMIT_IN_PROGRESS"].includes(error.code) && !row.target_worker_session_id && !error.creationRecovery?.workerSessionId;
        const awaitingShadow = ["send","request_reclamation"].includes(readDispatchRequest(row).action) && !row.operation_id
          && /^(SHADOW_|PROVIDER_|ETIMEDOUT|ECONN)/.test(String(error.code));
        dispatch.update(id, { status: awaitingShadow ? "waiting_dispatch" : error.creationPending ? "preparing" : waiting ? "waiting_workspace" : "failed",
          error_code: error.code ?? "DISPATCH_FAILED", error_message: String(error.message ?? error.code ?? "DISPATCH_FAILED").slice(0, 2000) });
      }
      dispatch.scheduleReports();
      return dispatch.get(id);
    }
  };
}
