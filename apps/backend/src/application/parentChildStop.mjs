import { isDirectUserOperation } from "./manualChildStop.mjs";

export function parseParentChildStop(message) {
  if (message.images?.length || message.files?.length || message.mentions?.length) return null;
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
  async function execute(reference, operation, command) {
    if (readOnly) return {results:[], message:"当前会话无法停止子任务。"};
    const scope = { operationId:operation.operationId, sessionId:operation.sessionId,
      workerSessionId:reference.metadata.session.workerSessionId, logicalSessionId:reference.logicalSessionId, bindingId:reference.bindingId };
    const intent = await store.beginParentChildStop(scope, command, now());
    if (intent.results) return intent;
    const results = [];
    for (const target of intent.targets) {
      const {child, interrupt: action, ...base} = await store.inspectParentChildStopTarget(scope, target);
      if (child) notifyChild?.(child);
      if (!action) { results.push(base); continue; }
      try {
        await interrupt(action.sessionId, operation.source, {expectedBindingId:action.bindingId,
          expectedTurnId:action.turnId, reason:"parent_user_interrupt"});
        const after = await store.inspectParentChildStopTarget(scope, target);
        results.push({...base, state:after.state === "paused_idle" ? "stopped" : "stop_requested"});
      } catch (error) {
        results.push({...base, state:error.code === "SESSION_INTERRUPT_TIMEOUT" ? "stop_requested" : "stop_unconfirmed",
          code:error.code ?? "SESSION_INTERRUPT_FAILED"});
      }
    }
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
    return store.completeParentChildStop(scope, results, message);
  }
  return (reference, operation, command) => {
    if (!operation || operation.sessionId !== reference.sessionId || !isDirectUserOperation(operation)) {
      throw Object.assign(new Error("子任务停止操作需要当前用户指令。"), { code: "CHILD_STOP_USER_REQUIRED" });
    }
    if (flights.has(operation.operationId)) return flights.get(operation.operationId);
    const flight = execute(reference, operation, command).finally(() => flights.delete(operation.operationId));
    flights.set(operation.operationId, flight);
    return flight;
  };
}
