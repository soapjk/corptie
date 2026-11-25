import { assertChildAutomationAllowed } from "../application/manualChildStop.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createCoordinationDispatchExecution(store, dispatch) {
  function prepare(id) {
    const row = dispatch.get(id);
    if (!row || !["accepted", "preparing", "waiting_workspace"].includes(row.status)) return null;
    const { metadata, scope } = dispatch.sourceContext(row), request = JSON.parse(row.request_json);
    if (request.action === "send") assertChildAutomationAllowed(store, row.target_task_id);
    const runtime = JSON.parse(row.runtime_json);
    const canonical = !row.target_task_id && dispatch.pendingCreation(row.parent_task_id, row.source_role_id, request, runtime);
    if (canonical && canonical.dispatch_id !== id) { dispatch.retireDuplicateCreation(row, canonical, request); return null; }
    if (request.action === "request_reclamation") {
      const child = store.selectOne("SELECT parent_task_id,work_id,deletion_status FROM tasks WHERE id=?", [row.target_task_id]);
      if (!child || child.parent_task_id !== scope.parent.id || child.work_id !== scope.parent.work_id) fail("TASK_PARENT_OUTSIDE_SCOPE");
      if (child.deletion_status === "deleted") {
        dispatch.update(id, {status:"completed", error_code:null, error_message:null});
        return null;
      }
      assertChildAutomationAllowed(store, row.target_task_id);
      if (!dispatch.shadow) fail("SHADOW_UNAVAILABLE");
    }
    const management = request.action === "request_reclamation" || request.action === "send" && dispatch.shadow && !dispatch.requests?.forShadow(row.executor_session_id)
      && !runtime.managementExecutorSessionId && !dispatch.shadow.forShadow(row.executor_session_id);
    if (!management) dispatch.update(id, { status: "preparing", error_code: null, error_message: null });
    return { row: dispatch.get(id), metadata, request, runtime, mode: management ? "management" : row.target_task_id ? "send" : "create",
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
      if (prepared.mode === "management") {
        if (request.action === "request_reclamation" && dispatch.childDelivery) {
          const active = store.selectOne(`SELECT operation_id,state FROM child_task_delivery_operations
            WHERE child_task_id=? AND state IN ('queued','running','waiting','blocked')
            ORDER BY created_at DESC,rowid DESC LIMIT 1`, [row.target_task_id]);
          if (active && active.state !== "blocked") {
            dispatch.childDelivery.wake(active.operation_id);
            dispatch.update(id,{status:"completed",error_code:null,error_message:null});
            return dispatch.get(id);
          }
          if (active?.state === "blocked") {
            const review = store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE task_id=?", [row.target_task_id]);
            if (review && dispatch.childDelivery.reviewMatchesLatestDispatch(review)
                && active.operation_id === review.report_id + ":" + row.target_task_id) {
              dispatch.childDelivery.requestShadowDelivery(row.target_task_id);
              dispatch.update(id,{status:"completed",error_code:null,error_message:null});
              return dispatch.get(id);
            }
          }
        }
        const target = dispatch.shadow.readyRecipient(prepared.ownerId);
        const message = dispatch.mailbox.receiveEvent({ recipientSessionId: target.sessionId, sourceType: "background", sourceId: id,
          body: request.action === "request_reclamation"
            ? `父会话请求正式回收直属子任务。核对当前交付证据，已有作业沿用原有进度；符合条件时用 deliver 或 ready 进入宿主回收流程，阻塞时报告实际原因。保留父工作树改动。\n${JSON.stringify({dispatchId:id,taskId:row.target_task_id,text:request.text})}`
            : `主会话提交了对子任务的后续要求，尚未发送给子任务。由你判断并组织后续执行；需要交付原要求时使用 kind=dispatch、一个 action=send 指向此 taskId，宿主复用原派发及原文，不重复发送。不要要求主会话集成或验收。\n${JSON.stringify({ dispatchId: id, taskId: row.target_task_id, text: request.text })}`,
          intent: "action_required", idempotencyKey: `management:${id}`,
          authorization: { ownerLogicalSessionId: target.sessionId, sourceId: id, coordinationDispatchId: id, purpose: "shadow_requirement" } });
        dispatch.update(id, { status: "waiting_dispatch", error_code: "SHADOW_REVIEW_PENDING",
          error_message: "后续要求已交汇总影子处理", mailbox_message_id: message.messageId });
        return dispatch.get(id);
      }
      if (!row.target_task_id) {
        if (!targetTaskId) fail("COORDINATION_CREATED_TASK_REQUIRED");
        dispatch.collaboration.assertDirectChild(scope, store.getTask(targetTaskId));
        dispatch.update(id, { target_task_id: targetTaskId });
        row = dispatch.get(id);
      } else if (targetTaskId && targetTaskId !== row.target_task_id) fail("COORDINATION_TARGET_CHANGED");
      const child = store.getTask(row.target_task_id);
      dispatch.collaboration.assertDirectChild(scope, child);
      assertChildAutomationAllowed(store, child.id);
      const logical = store.getLogicalSessionByLegacySessionId(child.current_session_id);
      if (!logical || logical.activeBinding?.state !== "active") fail("RECIPIENT_SESSION_UNAVAILABLE");
      const message = dispatch.mailbox.receiveEvent({ recipientSessionId: logical.logicalSessionId, sourceType: "background", sourceId: id,
        body: request.text, intent: "action_required", idempotencyKey: id,
        authorization: { ownerLogicalSessionId: logical.logicalSessionId, sourceId: id,
          coordinationDispatchId: id, sourceSessionId: row.source_session_id, purpose: "child_instruction" } });
      const operationId = dispatch.mailbox.raw(logical.logicalSessionId, message.messageId).operation_id;
      dispatch.update(id, { mailbox_message_id: message.messageId, operation_id: operationId,
        status: "queued", request_json: JSON.stringify({ ...request, text: null }) });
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
        const awaitingShadow = ["send","request_reclamation"].includes(JSON.parse(row.request_json).action) && !row.operation_id
          && /^(SHADOW_|PROVIDER_|ETIMEDOUT|ECONN)/.test(String(error.code));
        dispatch.update(id, { status: awaitingShadow ? "waiting_dispatch" : error.creationPending ? "preparing" : waiting ? "waiting_workspace" : "failed",
          error_code: error.code ?? "DISPATCH_FAILED", error_message: String(error.message ?? error.code ?? "DISPATCH_FAILED").slice(0, 2000) });
      }
      dispatch.scheduleReports();
      return dispatch.get(id);
    }
  };
}
