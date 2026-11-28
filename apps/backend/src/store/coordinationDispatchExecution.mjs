import { assertChildAutomationAllowed } from "../application/manualChildStop.mjs";
import { readDispatchRequest } from "./storedDispatchRequest.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createCoordinationDispatchExecution(store, dispatch) {
  function prepare(id) {
    const row = dispatch.get(id);
    if (!row || !["accepted", "preparing", "waiting_workspace"].includes(row.status)) return null;
    const { metadata, scope } = dispatch.sourceContext(row), request = readDispatchRequest(row);
    const runtime = JSON.parse(row.runtime_json);
    const canonical = !row.target_task_id && dispatch.pendingCreation(row.parent_task_id, row.source_role_id, request, runtime);
    if (canonical && canonical.dispatch_id !== id) { dispatch.retireDuplicateCreation(row, canonical, request); return null; }
    if (request.action === "request_reclamation") {
      const child = store.selectOne("SELECT parent_task_id,project_id,deletion_status FROM tasks WHERE id=?", [row.target_task_id]);
      if (!child || child.parent_task_id !== scope.parent.id || child.project_id !== scope.parent.project_id) fail("TASK_PARENT_OUTSIDE_SCOPE");
      if (child.deletion_status === "deleted") {
        dispatch.update(id, {status:"completed", error_code:null, error_message:null});
        return null;
      }
      assertChildAutomationAllowed(store, row.target_task_id);
      return {row,request,mode:"reclamation",expectedSourceBindingId:scope.logical.activeBinding.bindingId};
    }
    dispatch.update(id, { status: "preparing", error_code: null, error_message: null });
    return { row: dispatch.get(id), metadata, request, runtime, mode: row.target_task_id ? "send" : "create",
      ownerId: dispatch.reportOwner(row), expectedSourceBindingId: scope.logical.activeBinding.bindingId };
  }
  return {
    prepareCoordinationDispatchExecution: prepare,
    commitCoordinationDispatchExecution(id, { expectedSourceBindingId, targetTaskId = null } = {}) {
      const prepared = prepare(id);
      if (!prepared) return dispatch.get(id);
      let { row } = prepared;
      const { request, expectedSourceBindingId: actual } = prepared;
      if (!expectedSourceBindingId || expectedSourceBindingId !== actual) fail("STALE_SESSION_ROUTE");
      const { scope } = dispatch.sourceContext(row);
      if (prepared.mode === "reclamation") return dispatch.handoffReclamation(row);
      if (!row.target_task_id) {
        if (!targetTaskId) fail("COORDINATION_CREATED_TASK_REQUIRED");
        dispatch.collaboration.assertDirectChild(scope, store.getTask(targetTaskId));
        if (request.closeoutMode === "host_on_result") {
          store.db.run("UPDATE tasks SET auto_reclaim_on_completion=1 WHERE id=? AND NOT EXISTS (SELECT 1 FROM child_reclaim_setting_changes WHERE task_id=?)", [targetTaskId,targetTaskId]);
        }
        dispatch.update(id, { target_task_id: targetTaskId });
        row = dispatch.get(id);
      } else if (targetTaskId && targetTaskId !== row.target_task_id) fail("COORDINATION_TARGET_CHANGED");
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
        const waiting = error.code === "TASK_HIERARCHY_BUSY" && !row.target_task_id && !error.creationRecovery?.taskId;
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
