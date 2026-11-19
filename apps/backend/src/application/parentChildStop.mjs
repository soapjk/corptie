import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { isDirectUserOperation, manualChildHold } from "./manualChildStop.mjs";

export function parseParentChildStop(message) {
  if (message.images?.length || message.mentions?.length) return null;
  const text = message.text.trim();
  const selected = /^停止子任务[：:]\s*(.+)$/u.exec(text);
  if (selected) return { selector: selected[1].trim() };
  if (/^(?:请)?(?:先)?停止(?:所有|全部)?子任务(?:吧)?(?:[。！!]|[，,。]\s*(?:我(?:要|想)|先(?:看|梳理|检查|总览)).*)?$/u.test(text)) {
    return { selector: null };
  }
  return null;
}

export function createParentChildStop({ store, interrupt, notifyChild, readOnly = false, now = () => new Date().toISOString() }) {
  const flights = new Map();
  function save(operation, value) {
    const current = store.getAgentTask(operation.taskId);
    store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE task_id=?",
      [JSON.stringify({ ...current.executionEvidence, parentChildStop: value }), operation.taskId]);
    store.scheduleSave();
  }
  function getActive(session) {
    if (!session) return null;
    const work = store.getRunningAgentTaskForSession(session.id);
    const turnId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId
      ?? store.listUnsettledSessionTurns(session.id).at(-1)?.turn_id ?? work?.targetTurnId ?? null;
    return work || turnId || sessionHasActiveRun(session) ? { work, turnId } : null;
  }
  function availableChild(child, parent) {
    return child?.parent_task_id === parent.id && child.work_id === parent.work_id
      && !child.archived && !child.deletion_status && child.lifecycle_state !== "done";
  }
  async function execute(reference, operation, command) {
    const parent = store.getTask(reference.metadata.session.taskId);
    const route = store.getLogicalSession(reference.logicalSessionId);
    if (readOnly || !parent || parent.archived || parent.deletion_status || parent.current_session_id !== operation.sessionId
      || route?.activeBinding?.bindingId !== reference.bindingId) {
      return { results: [], message: "当前会话无法停止子任务。" };
    }
    const existing = operation.executionEvidence?.parentChildStop;
    if (existing?.results) return existing;
    const children = store.selectAll("SELECT * FROM tasks WHERE parent_task_id=? ORDER BY created_at,id", [parent.id])
      .filter(child => availableChild(child, parent));
    const selected = command.selector === null ? children :
      children.filter(child => child.id === command.selector || child.title === command.selector);
    if (!existing && command.selector !== null && selected.length !== 1) {
      return { results: [], message: selected.length ? "有多个同名子任务，请在「停止子任务：」后使用任务 ID。" : "没有找到这个直属子任务。" };
    }
    // Freeze precisely the original targets before any Provider calls. This
    // also holds idle children with queued work and survives a host restart.
    const intent = existing ?? {
      taskIds: selected.map(child => child.id),
      occurredAt: now(),
      targets: selected.map(child => {
        const session = child.current_session_id && store.getSession(child.current_session_id);
        const active = getActive(session);
        return { taskId: child.id, sessionId: session?.id ?? null, active: Boolean(active),
          operationId: active?.work?.taskId ?? null, turnId: active?.turnId ?? null };
      })
    };
    if (!existing) save(operation, intent);
    const results = await Promise.all(intent.targets.map(async target => {
      const { taskId } = target;
      const child = store.getTask(taskId);
      const base = { taskId, title: child?.title ?? taskId };
      if (!availableChild(child, parent)) return { ...base, state: "unavailable", queued: 0 };
      const session = child.current_session_id && store.getSession(child.current_session_id);
      const queued = session ? store.selectOne("SELECT COUNT(*) AS count FROM agent_operations WHERE session_id=? AND status='queued'", [session.id]).count : 0;
      const active = getActive(session);
      notifyChild?.(child);
      if (!active) return { ...base, state: "paused_idle", queued };
      if (!target.active || target.sessionId !== session.id || target.operationId !== (active.work?.taskId ?? null)
        || target.turnId !== active.turnId || !manualChildHold(store, taskId)) {
        return { ...base, state: "target_changed", queued };
      }
      try {
        const binding = store.getLogicalSessionByLegacySessionId(session.id)?.activeBinding;
        if (!binding || binding.state !== "active") return { ...base, state: "stop_unconfirmed", code: "RECIPIENT_SESSION_UNAVAILABLE", queued };
        await interrupt(session.id, operation.source, { expectedBindingId: binding.bindingId,
          expectedTurnId: active.turnId, reason: "parent_user_interrupt" });
        const settled = !getActive(store.getSession(session.id));
        return { ...base, state: settled ? "stopped" : "stop_requested", queued };
      } catch (error) {
        return { ...base, state: error.code === "SESSION_INTERRUPT_TIMEOUT" ? "stop_requested" : "stop_unconfirmed",
          code: error.code ?? "SESSION_INTERRUPT_FAILED", queued };
      }
    }));
    const descriptions = {
      paused_idle: "已暂停自动推进，当前没有运行回合",
      stopped: "当前回合已停止，自动推进已暂停",
      stop_requested: "已请求中断，仍待确认回合结束。自动推进已暂停",
      stop_unconfirmed: "中断未确认，自动推进已暂停",
      target_changed: "原运行已变化，当前回合未中断",
      unavailable: "子任务已不可用"
    };
    const message = results.length ? results.map(result => {
      const queue = result.queued ? `，${result.queued} 条排队指令已保留` : "";
      return `${result.title}：${descriptions[result.state]}${queue}${result.code ? `（${result.code}）` : ""}。`;
    }).join("\n") : "当前没有可暂停的直属子任务。";
    const receipt = { ...intent, results, message };
    save(operation, receipt);
    return receipt;
  }
  return (reference, operation, command) => {
    if (!operation || operation.sessionId !== reference.sessionId || !isDirectUserOperation(operation)) {
      throw Object.assign(new Error("子任务停止操作需要当前用户指令。"), { code: "CHILD_STOP_USER_REQUIRED" });
    }
    if (flights.has(operation.taskId)) return flights.get(operation.taskId);
    const flight = execute(reference, operation, command).finally(() => flights.delete(operation.taskId));
    flights.set(operation.taskId, flight);
    return flight;
  };
}
