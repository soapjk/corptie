import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { isDirectUserOperation, manualChildHold } from "../application/manualChildStop.mjs";

function save(store, operation, value) {
  const current = store.getAgentTask(operation.operationId);
  store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?",
    [JSON.stringify({ ...current.executionEvidence, parentChildStop: value }), operation.operationId]);
  store.scheduleSave();
}
function getActive(store, session) {
  if (!session) return null;
  const work = store.getRunningAgentTaskForSession(session.id);
  const turnId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId
    ?? store.listUnsettledSessionTurns(session.id).at(-1)?.turn_id ?? work?.targetTurnId ?? null;
  return work || turnId || sessionHasActiveRun(session) ? { work, turnId } : null;
}
function availableChild(child, parent) {
  return child?.parent_logical_session_id === parent.id && child.project_id === parent.project_id
    && !child.archived && !child.deletion_status && child.lifecycle_state !== "done";
}
function requireOperation(store, scope) {
  const operation = store.getAgentTask(scope.operationId);
  if (!operation || operation.sessionId !== scope.sessionId || !isDirectUserOperation(operation)) {
    throw Object.assign(new Error("子任务停止操作需要当前用户指令。"), {code:"CHILD_STOP_USER_REQUIRED"});
  }
  return operation;
}

export function beginParentChildStop(store, scope, command, occurredAt) {
  const operation = requireOperation(store, scope);
  const parent = store.getWorkerSession(scope.workerSessionId);
  const route = store.getLogicalSession(scope.logicalSessionId);
  if (!parent || parent.id !== scope.logicalSessionId || parent.archived || parent.deletion_status || parent.legacy_session_id !== operation.sessionId
    || route?.activeBinding?.bindingId !== scope.bindingId) {
    return { results: [], message: "当前会话无法停止子任务。" };
  }
  const existing = operation.executionEvidence?.parentChildStop;
  if (existing?.results) return existing;
  const children = store.selectAll(`SELECT t.*,t.logical_session_id AS id FROM logical_sessions t
    WHERE parent_logical_session_id=? AND ${ordinaryWorker()} AND t.deleted_at IS NULL ORDER BY created_at,t.logical_session_id`, [parent.id])
    .filter(child => availableChild(child, parent));
  const selected = command.selector === null ? children :
    children.filter(child => child.id === command.selector || child.title === command.selector);
  if (!existing && command.selector !== null && selected.length !== 1) {
    return { results: [], message: selected.length ? "有多个同名子任务，请在「停止子任务：」后使用任务 ID。" : "没有找到这个直属子任务。" };
  }
  // Freeze precisely the original targets before any Provider calls. This
  // also holds idle children with queued work and survives a host restart.
  const intent = existing ?? {
    workerSessionIds: selected.map(child => child.id),
    occurredAt: occurredAt,
    targets: selected.map(child => {
      const session = child.legacy_session_id && store.getSession(child.legacy_session_id);
      const active = getActive(store, session);
      return { workerSessionId: child.id, sessionId: session?.id ?? null, active: Boolean(active),
        operationId: active?.work?.operationId ?? null, turnId: active?.turnId ?? null };
    })
  };
  if (!existing) save(store, operation, intent);
  return intent;
}

export function inspectParentChildStopTarget(store, scope, target) {
  const operation = requireOperation(store, scope);
  const parent = store.getWorkerSession(scope.workerSessionId), child = store.getWorkerSession(target.workerSessionId);
  const route = store.getLogicalSession(scope.logicalSessionId);
  const base = {workerSessionId:target.workerSessionId, title:child?.title ?? target.workerSessionId};
  if (!parent || parent.id !== scope.logicalSessionId || parent.archived || parent.deletion_status || parent.legacy_session_id !== operation.sessionId ||
      route?.activeBinding?.bindingId !== scope.bindingId || !availableChild(child,parent) ||
      !operation.executionEvidence?.parentChildStop?.workerSessionIds?.includes(target.workerSessionId)) return {...base,state:"unavailable",queued:0};
  const session = child.legacy_session_id && store.getSession(child.legacy_session_id);
  const queued = session ? store.selectOne("SELECT COUNT(*) AS count FROM agent_operations WHERE session_id=? AND status='queued'", [session.id]).count : 0;
  const active = getActive(store, session);
  if (!active) return { ...base, child, state:"paused_idle", queued };
  if (!target.active || target.sessionId !== session.id || target.operationId !== (active.work?.operationId ?? null)
      || target.turnId !== active.turnId || !manualChildHold(store, child.id)) return {...base,child,state:"target_changed",queued};
  const binding = store.getLogicalSessionByLegacySessionId(session.id)?.activeBinding;
  if (binding?.state !== "active") return {...base,child,state:"stop_unconfirmed",code:"RECIPIENT_SESSION_UNAVAILABLE",queued};
  return {...base,child,queued,interrupt:{sessionId:session.id,bindingId:binding.bindingId,turnId:active.turnId}};
}

export function completeParentChildStop(store, scope, results, message) {
  const operation = requireOperation(store, scope), intent = operation.executionEvidence?.parentChildStop;
  if (!intent) throw Object.assign(new Error("Child stop intent changed"), {code:"CHILD_STOP_TARGET_CHANGED"});
  if (intent.results) return intent;
  const receipt = {...intent,results,message};
  save(store, operation, receipt);
  return receipt;
}
