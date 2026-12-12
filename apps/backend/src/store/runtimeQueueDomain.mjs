import { messageDomainHandlers } from "./messageDomainCommands.mjs";
import { runtimeQueueRunIdentity } from "../utils/agentWorkQueue.mjs";
import { isInteractiveClientMessage } from "../application/conversationMessage.mjs";
import { sessionDispatchBusy } from './messageDomainCommands.mjs';
import { awaitingDispatchReceipt } from '../utils/dispatchDecision.mjs';
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";
import { isMainThread } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { conversationWorktreeBlocker } from '../application/projectChatReadOnlyTurnService.mjs';
import { sessionHasActiveRun } from '../utils/sessionPresentation.mjs';
import { dispatchBlocked, dispatchReady } from '../utils/dispatchDecision.mjs';
import { redactInlineSecrets } from '../utils/providerRawMetadata.mjs';
import { workspaceContinuationDomainHandlers as continuation } from './workspaceContinuationDomain.mjs';

const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
const attempted = task => Boolean(task?.source?.runtimeDispatchAttempted || task?.source?.mailboxDispatchAttempted || task?.targetTurnId);

// A queue operation is a fixed command, not a read/modify/write sequence on HTTP.
// External execution begins only after a durable intent has been acknowledged.
export function createRuntimeQueueDomain(store, { core, mailbox, requests, productEvents }) {
  if (isMainThread) throw new Error('Runtime queue persistence requires a database Worker.');
  const emit = (type, task, extra = {}) => productEvents.recordProductEvent({ type,
    payload: { sessionId: task.sessionId, task, ...extra }, options: { sessionId: task.sessionId, source: task.source },
    eventId: randomUUID(), createdAt: new Date().toISOString() });
  function noteContinuation(method, task) {
    const result = continuation[method](store, task);
    for (const event of result.events) productEvents.recordProductEvent({ ...event,
      eventId: randomUUID(), createdAt: new Date().toISOString(), options: { sessionId: task.sessionId } });
    return result.value;
  }
  function match(expected, preparing = true) {
    if (!expected?.taskId) return null;
    const task = store.getAgentTask(expected.taskId);
    if (!task || task.sessionId !== expected.sessionId || task.agentId !== expected.agentId
      || task.status !== expected.status || task.startedAt !== expected.startedAt
      || (preparing && (task.deliveryId !== expected.deliveryId || task.targetTurnId !== expected.targetTurnId
        || task.kind !== expected.kind || task.text !== expected.text
        || !isDeepStrictEqual(task.source?.messageContent, expected.source?.messageContent)
        || task.source?.recipientSessionId !== expected.source?.recipientSessionId
        || attempted(task) !== attempted(expected) || awaitingDispatchReceipt(task) !== awaitingDispatchReceipt(expected)))) return null;
    return task;
  }
  function notify(task) {
    mailbox?.reportDispatchBlock?.(task);
    if (task.source?.mailboxMessageId) mailbox.notify(mailbox.logical(task.sessionId));
  }
  function block(task, reason) {
    if (!task || reason.allowed || reason.kind === 'settled' || terminalStatuses.has(task.status)) return task;
    const reasonDTO = { code: reason.code, kind: reason.kind,
      message: redactInlineSecrets(String(reason.message ?? reason.code)).slice(0, 1200),
      ...(reason.instructionId ? { instructionId: reason.instructionId } : {}),
      ...(reason.sessionId ? { sessionId: reason.sessionId } : {}) };
    if (JSON.stringify(task.source?.dispatchBlock) === JSON.stringify(reasonDTO)) { notify(task); return task; }
    task = store.updateAgentTask(task.taskId, { ...(reason.kind === 'rejected' ? { status: 'failed' } : {}),
      lastError: reasonDTO.message, source: { ...task.source, dispatchBlock: reasonDTO } });
    if (task.status === 'failed') {
      const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.taskId);
      if (delivery?.sessionId === task.sessionId && delivery.status === 'queued' && !delivery.attemptCount
          && !delivery.providerTurnId && !delivery.providerAcknowledgedAt) {
        store.updateMessageDelivery(delivery.deliveryId, {status: 'failed', lastError: reasonDTO.message});
      }
      noteContinuation('recordWorkspaceContinuationSettled', task);
    }
    emit(task.status === 'failed' ? 'AgentWorkFailed' : 'AgentWorkDispatchBlocked', task, { reason: reasonDTO });
    notify(task);
    return task;
  }
  function policy(task, supportsNoTools = false, session = store.getSession(task.sessionId),
      logical = store.getLogicalSessionByLegacySessionId(task.sessionId), boundRole) {
    if (awaitingDispatchReceipt(task) || task.source?.liveDispatchReserved || task.status === 'queued' && attempted(task)) return dispatchBlocked('PROVIDER_RECEIPT_PENDING', 'blocked');
    if (!session || session.archived || session.deletedAt || session.status === 'deleted') return dispatchBlocked('RECIPIENT_SESSION_NOT_FOUND', 'blocked');
    if (session.taskId && childReclamationActive(store, session.taskId))
      return dispatchBlocked('CHILD_RECLAMATION_IN_PROGRESS','rejected','宿主已接管该子任务并正在回收。');
    if (logical?.transitionState) return dispatchBlocked('WORKSPACE_TRANSITION_IN_PROGRESS');
    if (logical && logical.activeBinding?.state !== 'active') return dispatchBlocked('MAILBOX_ROUTE_UNAVAILABLE', 'blocked');
    if (task.source?.type === 'mailbox_event' && task.source.dispatchBlock?.code === 'SESSION_BUSY'
        && sessionDispatchBusy(store, session, task.sessionId, task.source.deliveryId ?? null))
      return dispatchBlocked('SESSION_BUSY', 'waiting', task.source.dispatchBlock.message);
    const bound = boundRole ?? core.getAgentForSession(task.sessionId);
    if (!bound) return dispatchBlocked('SESSION_ROLE_UNBOUND', 'blocked');
    if (bound.agentId !== task.agentId) return dispatchBlocked('AGENT_WORK_BINDING_CHANGED', 'rejected');
    const registry = { supports: () => supportsNoTools,
      get: () => ({ descriptor: { metadata: { backgroundExecutionPolicies: supportsNoTools ? ['no-tools'] : [] } } }) };
    const blocker = conversationWorktreeBlocker(store, registry, { sessionId: task.sessionId,
      providerId: logical?.activeBinding?.providerId }, task);
    if (blocker) return dispatchBlocked(blocker.reason, 'waiting', blocker.message);
    return mailbox?.dispatchDecision(task) ?? dispatchReady();
  }
  function markDispatchIntent(task) {
    mailbox?.validateOperation(task);
    // Pre-upgrade queued mail may have the mailbox ID but no dispatch receipt.
    if (task.source?.mailboxMessageId) mailbox.ensureMailboxDelivery(task, mailbox.logical(task.sessionId));
    noteContinuation('assertWorkspaceContinuationTarget', task);
    const { dispatchBlock, ...source } = task.source ?? {};
    task = store.updateAgentTask(task.taskId, { source: { ...source, runtimeDispatchAttempted: true,
      ...(source.mailboxMessageId ? { mailboxDispatchAttempted: true } : {}) }, lastError: null });
    if (dispatchBlock) emit('AgentWorkDispatchReady', task);
    emit('AgentWorkPreparing', task);
    return task;
  }
  function recoveredReceiptTurn(task) {
    if (!awaitingDispatchReceipt(task) || task.targetTurnId || !task.source?.deliveryId) return null;
    const delivery = store.getMessageDelivery(task.source.deliveryId);
    return delivery?.sessionId === task.sessionId && delivery.messageId === (task.source.messageId ?? task.taskId)
      && delivery.providerAcknowledgedAt ? delivery.providerTurnId : null;
  }
  function holdForProviderReceipt(task, message) {
    const evidence = { ...task.executionEvidence, restartRecovery: { state: 'awaiting_provider_receipt',
      reason: 'DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE', occurredAt: new Date().toISOString() } };
    store.db.run('UPDATE agent_operations SET execution_evidence_json=? WHERE task_id=?', [JSON.stringify(evidence), task.taskId]);
    task = store.updateAgentTask(task.taskId, { lastError: redactInlineSecrets(String(message ?? '执行结果尚未确认，保留原任务并等待终态。')) });
    store.scheduleSave();
    const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.taskId);
    if (delivery?.sessionId === task.sessionId && ['queued', 'dispatching'].includes(delivery.status) && !delivery.providerTurnId && !delivery.providerAcknowledgedAt) {
      store.updateMessageDelivery(delivery.deliveryId, { status: 'failed', lastError: 'PROVIDER_RECEIPT_MISSING: ' + task.lastError });
    }
    return block(task, dispatchBlocked('PROVIDER_RECEIPT_PENDING', 'blocked', task.lastError));
  }
  function hasPendingWork(session) {
    return sessionHasActiveRun(session)
      || !!store.selectOne("SELECT 1 FROM agent_operations WHERE session_id=? AND status IN ('queued','running') LIMIT 1", [session.id])
      || store.hasUnsettledSessionTurn(session.id)
      || !!store.selectOne("SELECT 1 FROM message_deliveries WHERE session_id=? AND status IN ('dispatching','accepted','processing') LIMIT 1", [session.id]);
  }
  function idleAdmission(input, session, logical, claimIdle, supportsNoTools) {
    const bound = core.getAgentForSession(session.id);
    if (!bound || bound.agentId !== input.agentId) {
      throw Object.assign(new Error("The Session role binding changed before admission."),
        { code: "AGENT_WORK_BINDING_CHANGED", statusCode: 409 });
    }
    if (!claimIdle) return false;
    const task = { taskId: input.messageId, sessionId: session.id, agentId: input.agentId, kind: "user",
      text: input.text, source: input.source, createdAt: input.createdAt };
    if (!(isInteractiveClientMessage(task) || input.source.type === "feishu") || logical.transitionState || hasPendingWork(session)) return false;
    if (session.taskId && requests.accepts({ sessionId: session.id, logicalSessionId: logical.logicalSessionId }, input.source)) return false;
    return policy(task, supportsNoTools, session, logical, bound).allowed;
  }
  return {
    endMessageReceiptWait({ sessionId, taskId }) {
      const task = store.getAgentTask(taskId);
      if (!task || task.sessionId !== sessionId || task.kind !== "user" || !isDirectUserMessageSource(task.source?.type)) return null;
      if (task.status === "failed" && task.source?.dispatchBlock?.code === "RECEIPT_WAIT_ENDED") return task;
      if (!["running", "queued"].includes(task.status) || !awaitingDispatchReceipt(task) || task.targetTurnId) return null;
      const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? taskId);
      if (!delivery || delivery.sessionId !== sessionId || delivery.status !== "failed" || delivery.providerTurnId
          || delivery.providerAcknowledgedAt || store.hasUnsettledSessionTurn(sessionId)) return null;
      const message = "已结束等待。原消息是否送达仍未知，如需重发请手动发送。";
      const ended = store.updateAgentTask(taskId, { status: "failed", lastError: message, source: { ...task.source,
        dispatchBlock: { code: "RECEIPT_WAIT_ENDED", kind: "settled", message } } });
      emit("AgentWorkFailed", ended);
      return ended;
    },
    readClientIntentKeys(deviceId) {
      return store.selectAll(`SELECT request_id FROM client_message_receipts WHERE device_id=?
        UNION SELECT request_id FROM client_command_receipts WHERE device_id=?`, [deviceId,deviceId]).map(row => row.request_id);
    },
    readOrdinaryMessageScope(sessionId, supportsNoTools) {
      const session = store.getSession(sessionId), logical = store.getLogicalSessionByLegacySessionId(sessionId);
      if (!session?.agentId || !logical || session.archived || session.deletedAt || logical.archived || logical.deletedAt) return false;
      const task = { sessionId, agentId: session.agentId, kind: "user", source: {type: "remote-client"} };
      if (session.taskId && requests.accepts({sessionId, logicalSessionId: logical.logicalSessionId}, task.source)) return false;
      if (!policy(task, supportsNoTools, session, logical).allowed) return false;
      return { busy: hasPendingWork(session) };
    },
    admitUserMessage(input, options = {}) {
      return messageDomainHandlers.admitUserMessage(store, input, options, options.claimIdle || options.requireBoundRole ? (session, logical) => {
        return idleAdmission(input, session, logical, options.claimIdle, options.supportsNoTools);
      } : null);
    },
    releaseLiveQueuedMessage(sessionId, taskId) {
      const task = store.getAgentTask(taskId);
      if (task?.sessionId !== sessionId || task.status !== "queued" || !task.source.liveDispatchReserved) return false;
      const {liveDispatchReserved, ...source} = task.source;
      store.updateAgentTask(taskId, {source});
      return true;
    },
    projectLiveMessageStart(sessionId, taskId, startedAt) {
      const pending = store.getAgentTask(taskId);
      if (pending?.sessionId !== sessionId || pending.status !== "queued" || !pending.source?.liveDispatchReserved || attempted(pending))
        throw new Error("Live message projection no longer owns the pending task.");
      const delivery = store.getMessageDeliveryForMessage(taskId);
      if (delivery?.status !== "queued" || !store.claimAgentTask(taskId))
        throw new Error("Live message projection could not start its task.");
      const {liveDispatchReserved, ...source} = pending.source;
      const task = store.updateAgentTask(taskId, { startedAt, source: { ...source, runtimeDispatchAttempted: true } });
      store.updateMessageDelivery(delivery.deliveryId, { status: "dispatching", attemptCount: 1, lastAttemptAt: startedAt });
      return { task };
    },
    projectLiveMessageEnd(sessionId, taskId, bindingId, turnId, status) {
      const task = store.getAgentTask(taskId);
      const delivery = store.getMessageDeliveryForMessage(taskId);
      if (task?.sessionId !== sessionId || delivery?.bindingId !== bindingId || delivery.providerTurnId !== turnId
          || task.targetTurnId !== turnId || !terminalStatuses.has(status)) throw new Error("Live terminal identity mismatch.");
      if (task.status === "running") {
        const updated = store.updateAgentTask(taskId, { status });
        emit("AgentWorkCompleted", updated);
      }
      if (!terminalStatuses.has(delivery.status)) store.updateMessageDelivery(delivery.deliveryId, { status });
    },
    readRuntimeQueueSnapshot(sessionId, taskIds = [], includePredecessors = false) {
      if (!Array.isArray(taskIds) || taskIds.length > 1000) throw new Error('Runtime queue pages are bounded to 1000 operations.');
      const session = store.getSession(sessionId), logical = store.getLogicalSessionByLegacySessionId(sessionId);
      const running = store.getRunningAgentTaskForSession(sessionId);
      const prior = includePredecessors ? store.selectAll(`SELECT task_id FROM agent_operations
        WHERE session_id=? AND status='queued' AND COALESCE(json_extract(source_json,'$.liveDispatchReserved'),0)=0
        ORDER BY priority DESC,created_at,task_id LIMIT 1000`, [sessionId]) : [];
      const rows = taskIds.length ? store.selectAll(`SELECT task_id FROM agent_operations
        WHERE session_id=? AND status='queued' AND task_id IN (${taskIds.map(() => '?').join(',')})
        ORDER BY CASE WHEN json_extract(source_json,'$.coordinationPurpose')='parent_report' THEN 1 ELSE 0 END,
          priority DESC,created_at ASC,task_id ASC`, [sessionId, ...taskIds]) : [];
      return { session, logical, boundAgent: core.getAgentForSession(sessionId), running,
        ...(includePredecessors && { priorUnsettled: store.hasUnsettledSessionTurn(sessionId) ||
          Boolean(store.selectOne("SELECT 1 FROM message_deliveries WHERE session_id=? AND status IN ('dispatching','accepted','processing') LIMIT 1", [sessionId])) }),
        receiptTurnId: recoveredReceiptTurn(running),
        terminal: running ? store.terminalTurnForAgentWork(running) : null,
        queued: [...new Set([...prior, ...rows].map(row => row.task_id))].map(id => store.getAgentTask(id)),
        runIdentity: runtimeQueueRunIdentity(session, logical) };
    },
    decideRuntimeQueueOperation(expected, supportsNoTools = false) {
      const task = match(expected);
      return task ? { task, decision: policy(task, supportsNoTools) } : { task: null, decision: dispatchBlocked('OPERATION_CHANGED') };
    },
    recordRuntimeQueueBlock(expected, reason) { return block(match(expected), reason); },
    rerouteRuntimeQueueOperation(expected, target) {
      const task = match(expected);
      if (!task || task.status !== 'queued' || attempted(task) || awaitingDispatchReceipt(task)) return null;
      const logical = store.getLogicalSession(target.sessionId);
      if (logical?.legacySessionId !== target.providerSessionId || logical?.activeBinding?.state !== 'active') return null;
      return store.updateAgentTask(task.taskId, { sessionId: target.providerSessionId,
        source: { ...task.source, recipientSessionId: target.sessionId } });
    },
    recoverRuntimeQueueOperation(expected, observedRun) {
      let task = match(expected);
      if (!task || task.status !== 'running') return null;
      const receiptTurnId = recoveredReceiptTurn(task);
      if (receiptTurnId) {
        const { dispatchBlock, ...source } = task.source;
        task = store.updateAgentTask(task.taskId, { targetTurnId: receiptTurnId, source, lastError: null });
      }
      const terminal = store.terminalTurnForAgentWork(task);
      if (terminal) {
        task = store.updateAgentTask(task.taskId, { status: terminal.status, lastError: terminal.failure?.message ?? null,
          ...(terminal.status === 'cancelled' && task.executionEvidence?.manualChildStop?.actor === 'user'
            ? { cancellation: { actor: 'user', reason: 'CHILD_PAUSED_BY_USER' } } : {}) });
        emit('AgentWorkCompleted', task); noteContinuation('recordWorkspaceContinuationSettled', task); return task;
      }
      if (awaitingDispatchReceipt(task)) {
        if (receiptTurnId) emit("AgentWorkStarted", task);
        return task;
      }
      if (observedRun !== runtimeQueueRunIdentity(store.getSession(task.sessionId), store.getLogicalSessionByLegacySessionId(task.sessionId))) return null;
      if (attempted(task) || task.source?.batchId) return holdForProviderReceipt(task);
      task = store.updateAgentTask(task.taskId, { status: 'queued', startedAt: null, targetTurnId: null,
        lastError: 'Provider stopped before dispatch; work was requeued.' });
      emit('AgentWorkQueued', task, { queuePosition: null }); noteContinuation('recordWorkspaceContinuationRequeued', task); return task;
    },
    claimIdleUserDispatch(expected, observedRun, supportsNoTools) {
      const task = match(expected);
      if (!isInteractiveClientMessage(task) || task.status !== 'queued') return null;
      const session = store.getSession(task.sessionId);
      const logical = store.getLogicalSessionByLegacySessionId(task.sessionId);
      if (runtimeQueueRunIdentity(session, logical) !== observedRun || sessionHasActiveRun(session)
          || store.getRunningAgentTaskForSession(task.sessionId)) return null;
      const decision = policy(task, supportsNoTools);
      if (!decision.allowed) { block(task, decision); return null; }
      if (!match(expected)) return null;
      const claimed = store.claimAgentTask(task.taskId);
      return claimed ? markDispatchIntent(claimed) : null;
    },
    claimRuntimeQueueOperation(expected, supportsNoTools = false) {
      const task = match(expected);
      if (!task || task.status !== 'queued') return null;
      const decision = policy(task, supportsNoTools);
      if (!decision.allowed) { block(store.getAgentTask(task.taskId), decision); return null; }
      // Mailbox policy may retarget or settle an operation while reconciling it.
      if (!match(expected)) return null;
      return store.claimAgentTask(task.taskId);
    },
    prepareRuntimeQueueDispatch(expected, { observedRun, reconciledIdle = false, hostDecision = null, supportsNoTools = false } = {}) {
      let task = match(expected);
      if (!task || task.status !== 'running' || attempted(task)) return null;
      const decision = policy(task, supportsNoTools), session = store.getSession(task.sessionId), logical = store.getLogicalSessionByLegacySessionId(task.sessionId);
      const changed = runtimeQueueRunIdentity(session, logical) !== observedRun;
      if (changed || !decision.allowed || hostDecision?.allowed === false || (sessionHasActiveRun(session) && !reconciledIdle)) {
        // No external intent was issued: this specific claim can safely wait.
        task = store.updateAgentTask(task.taskId, { status: 'queued', startedAt: null });
        return { prepared: false, task: block(task, hostDecision?.allowed === false ? hostDecision
          : decision.allowed ? dispatchBlocked('SESSION_STATE_CHANGED') : decision) };
      }
      task = match(expected);
      if (!task) return null;
      try {
        return { prepared: true, task: markDispatchIntent(task) };
      } catch (error) {
        if (!task.source?.checklistContinuation || error.code !== 'CHECKLIST_CONTINUATION_RETIRED') throw error;
        return { prepared: false, task: block(task, dispatchBlocked(error.code, 'rejected', error.message)) };
      }
    },
    settleRuntimeQueueDispatch(expected, outcome) {
      let task = match(expected, false);
      if (!task || task.status !== 'running') return null;
      if (outcome.state === 'unknown') return holdForProviderReceipt(task, outcome.message);
      if (outcome.state === 'started') {
        if (task.targetTurnId && task.targetTurnId !== outcome.turnId) return null;
        task = store.updateAgentTask(task.taskId, { targetTurnId: outcome.turnId ?? task.targetTurnId, lastError: null });
        emit('AgentWorkStarted', task); noteContinuation('recordWorkspaceContinuationStarted', task); notify(task); return task;
      }
      if (task.targetTurnId || awaitingDispatchReceipt(task)) return null;
      if (!['not_dispatched', 'failed'].includes(outcome.state)) throw new Error('Unsupported runtime queue outcome.');
      const { runtimeDispatchAttempted, mailboxDispatchAttempted, ...source } = task.source ?? {};
      const retry = outcome.state === 'not_dispatched';
      if (outcome.unsentDeliveryId) {
        const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.taskId);
        if (delivery?.deliveryId !== outcome.unsentDeliveryId || delivery.sessionId !== task.sessionId ||
            delivery.status !== 'dispatching' || delivery.providerTurnId || delivery.providerAcknowledgedAt)
          return holdForProviderReceipt(task, '正在确认消息投递结果。');
        store.updateMessageDelivery(delivery.deliveryId, {status: retry ? 'queued' : 'failed', lastError: outcome.message});
      }
      task = store.updateAgentTask(task.taskId, { status: retry ? 'queued' : 'running',
        startedAt: retry ? null : task.startedAt, source });
      return block(task, dispatchBlocked(outcome.code ?? 'DISPATCH_FAILED', retry ? (outcome.kind ?? 'waiting') : 'rejected', outcome.message));
    }
  };
}
