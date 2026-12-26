import { sessionInterruptTarget } from "./sessionInteractionDomain.mjs";
import { queueBlock, queueHead, queueSummary, readMessageQueue, startQueueMessage } from "./messageQueue.mjs";
import { agentOperationFromRow } from "./repositories/agentWorkQueueRepository.mjs";
import { messageDomainHandlers } from "./messageDomainCommands.mjs";
import { runtimeQueueRunIdentity } from "../utils/agentWorkQueue.mjs";
import { isInteractiveClientMessage } from "../application/conversationMessage.mjs";
import { sessionDispatchBusy } from './messageDomainCommands.mjs';
import { awaitingDispatchReceipt, dispatchPhase } from '../utils/dispatchDecision.mjs';
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { childReclamationActive } from "./childReclamationActive.mjs";
import { failUnsubmittedChannel } from "./coordinationDeliveryDomain.mjs";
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
    if (!expected?.operationId) return null;
    const task = store.getAgentTask(expected.operationId);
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
  function blockChange(task, reason) {
    if (!task || reason.allowed || reason.kind === 'settled' || terminalStatuses.has(task.status)) return null;
    // The queue switch is independent of dispatchBlock (including budget,
    // provider and workspace holds). Never rewrite every pending operation.
    if (reason.code === "MESSAGE_QUEUE_PAUSED" || reason.code === "MESSAGE_QUEUE_PREDECESSOR") return null;
    const reasonDTO = { code: reason.code, kind: reason.kind,
      message: redactInlineSecrets(String(reason.message ?? reason.code)).slice(0, 1200),
      ...(reason.instructionId ? { instructionId: reason.instructionId } : {}),
      ...(reason.sessionId ? { sessionId: reason.sessionId } : {}) };
    // A repeated queue check is not a mailbox change. notify() also writes
    // the Session dependency version and a durable SessionMailboxChanged event.
    if (reason.kind !== "rejected" && isDeepStrictEqual(task.source?.dispatchBlock, reasonDTO)) return null;
    return reasonDTO;
  }
  function block(task, reason) {
    const reasonDTO = blockChange(task, reason);
    if (!reasonDTO) return task;
    task = store.updateAgentTask(task.operationId, { ...(reason.kind === 'rejected' ? { status: 'failed' } : {}),
      lastError: reasonDTO.message, source: { ...task.source, dispatchBlock: reasonDTO } });
    if (task.status === 'failed') {
      const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.operationId);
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
      logical = store.getLogicalSessionByLegacySessionId(task.sessionId), boundRole, probe = false) {
    if (awaitingDispatchReceipt(task) || task.source?.liveDispatchReserved || task.status === 'queued' && attempted(task)) return dispatchBlocked('PROVIDER_RECEIPT_PENDING', 'blocked');
    if (!session || session.deletedAt || session.status === 'deleted') return dispatchBlocked('RECIPIENT_SESSION_NOT_FOUND', 'blocked');
    if (session.deleting || logical?.deleting) return dispatchBlocked('SESSION_NOT_AVAILABLE', 'rejected', '会话已进入删除流程，无法发送消息。');
    if (session.archived) return dispatchBlocked('RECIPIENT_SESSION_ARCHIVED', 'blocked');
    if (session.workerSessionId && childReclamationActive(store, session.workerSessionId))
      return dispatchBlocked('CHILD_RECLAMATION_IN_PROGRESS','rejected','宿主已接管该子任务并正在回收。');
    const blocked = queueBlock(store, task, logical?.logicalSessionId);
    if (blocked) return dispatchBlocked(blocked, "paused");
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
    if (!mailbox) return dispatchReady();
    return mailbox.dispatchDecision(task, probe);
  }
  function markDispatchIntent(task) {
    // Pre-upgrade queued mail may have the mailbox ID but no dispatch receipt.
    if (task.source?.mailboxMessageId) mailbox.ensureMailboxDelivery(task, mailbox.logical(task.sessionId));
    noteContinuation('assertWorkspaceContinuationTarget', task);
    const { dispatchBlock, ...source } = task.source ?? {};
    task = store.updateAgentTask(task.operationId, { source: { ...source, runtimeDispatchAttempted: true,
      ...(source.mailboxMessageId ? { mailboxDispatchAttempted: true } : {}) }, lastError: null });
    if (startQueueMessage(store, task, task.startedAt)) requests.wakeQueued(task.sessionId);
    if (dispatchBlock) emit('AgentWorkDispatchReady', task);
    emit('AgentWorkPreparing', task);
    return task;
  }
  function recoveredReceiptTurn(task) {
    if (!awaitingDispatchReceipt(task) || task.targetTurnId || !task.source?.deliveryId) return null;
    const delivery = store.getMessageDelivery(task.source.deliveryId);
    return delivery?.sessionId === task.sessionId && delivery.messageId === (task.source.messageId ?? task.operationId)
      && delivery.providerAcknowledgedAt ? delivery.providerTurnId : null;
  }
  function holdForProviderReceipt(task, message, outcome = {}) {
    const timedOut = outcome.code === "PROVIDER_DISPATCH_TIMEOUT";
    const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.operationId);
    if (timedOut) {
      // A Provider event may have committed while we waited for admission.
      // A timeout cannot revoke it or attach to a later dispatch claim.
      if (task.targetTurnId || delivery?.providerAcknowledgedAt || delivery?.providerTurnId) return task;
      if (outcome.deliveryId || delivery) {
        if (!delivery || delivery.sessionId !== task.sessionId || delivery.deliveryId !== outcome.deliveryId
            || task.source?.deliveryId !== delivery.deliveryId || delivery.status !== "dispatching"
            || delivery.bindingId !== outcome.bindingId || delivery.routingVersion !== outcome.routingVersion
            || !delivery.attemptCount || !delivery.lastAttemptAt
            || delivery.pendingProviderTurnId && delivery.pendingProviderTurnId !== outcome.providerTurnId) return null;
        if (outcome.providerTurnId) {
          const existing = store.getSessionTurn(task.sessionId, delivery.bindingId, outcome.providerTurnId);
          if (existing && existing.routing_version === delivery.routingVersion &&
              ["running", "blocked", "completed", "failed", "cancelled"].includes(existing.execution_status)) {
            if (store.getMessageDeliveryForProviderTurn(task.sessionId, delivery.bindingId, outcome.providerTurnId)
                || store.getAgentTaskForTurn(task.sessionId, outcome.providerTurnId)) return null;
            messageDomainHandlers.recordMessageDispatchReceipt(store, { sessionId: task.sessionId,
              deliveryId: delivery.deliveryId, reference: delivery, operation: task,
              result: { delivery: "accepted", turnId: outcome.providerTurnId }, timestamp: existing.updated_at });
            const updated = store.getAgentTask(task.operationId);
            emit(terminalStatuses.has(updated.status) ? "AgentWorkCompleted" : "AgentWorkStarted", updated);
            return updated;
          }
          store.db.run("UPDATE message_deliveries SET pending_provider_turn_id=? WHERE delivery_id=?",
            [outcome.providerTurnId, delivery.deliveryId]);
        }
      }
    }
    const reason = redactInlineSecrets(String(message ?? '执行结果尚未确认，保留原任务并等待终态。'));
    const evidence = { ...task.executionEvidence, restartRecovery: { state: 'awaiting_provider_receipt',
      reason: timedOut ? outcome.code : 'DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE', occurredAt: new Date().toISOString() } };
    store.db.run('UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?', [JSON.stringify(evidence), task.operationId]);
    store.scheduleSave();
    if (!timedOut && delivery?.sessionId === task.sessionId && ['queued', 'dispatching'].includes(delivery.status) && !delivery.providerTurnId && !delivery.providerAcknowledgedAt) {
      store.updateMessageDelivery(delivery.deliveryId, { status: 'failed', lastError: 'PROVIDER_RECEIPT_MISSING: ' + reason });
    }
    return block(task, dispatchBlocked('PROVIDER_RECEIPT_PENDING', 'blocked', reason));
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
    const task = { operationId: input.messageId, sessionId: session.id, agentId: input.agentId, kind: "user",
      text: input.text, source: input.source, createdAt: input.createdAt };
    if (!(isInteractiveClientMessage(task) || input.source.type === "feishu") || logical.transitionState || hasPendingWork(session)) return false;
    if (session.workerSessionId && requests.accepts({ sessionId: session.id, logicalSessionId: logical.logicalSessionId }, input.source)) return false;
    return policy(task, supportsNoTools, session, logical, bound).allowed;
  }
  return {
    cancelQueuedUserMessage(input) {
      const cancelled = messageDomainHandlers.cancelQueuedUserMessage(store, input);
      if (cancelled) requests.wakeQueued(input.sessionId);
      return cancelled;
    },
    readMessageQueue(sessionId, after) { return readMessageQueue(store, sessionId, after); },
    setMessageQueuePaused(sessionId, paused, generation, stop = null) {
      const session = store.getSession(sessionId);
      if (!session || session.deletedAt || session.archived || typeof paused !== "boolean")
        throw Object.assign(new Error("Session unavailable"), { code: "SESSION_NOT_AVAILABLE" });
      // Only the host's authenticated interrupt path can supply this target.
      // Check the binding and execution inside the same writer transaction as
      // the pause. An exact live observation may precede its DB projection or
      // have finished while its lane was held, but cannot replace another turn.
      if (stop) {
        const target = sessionInterruptTarget(store, sessionId, { includeRunningWork: true });
        if (!paused || !stop.turnId || !target || target.sessionId !== sessionId
            || target.bindingId !== stop.bindingId || target.routingVersion !== stop.routingVersion
            || target.providerSessionId !== stop.providerSessionId || target.providerId !== stop.providerId
            || (target.turnId ? target.turnId !== stop.turnId : !stop.live)) {
          throw Object.assign(new Error("The execution changed before the queue could be paused."),
            { code: "SESSION_INTERRUPT_TARGET_CHANGED", statusCode: 409 });
        }
      }
      const current = queueSummary(store.selectOne("SELECT * FROM session_message_queues WHERE session_id=?", [sessionId]));
      // A Stop supersedes even an existing manual pause. A Resume issued
      // against the old generation must not undo the newly confirmed Stop.
      if (!stop && (current.paused === paused || current.generation !== generation)) return current;
      store.db.run(`INSERT INTO session_message_queues(session_id,paused,generation,revision) VALUES(?,?,1,1)
        ON CONFLICT(session_id) DO UPDATE SET paused=excluded.paused,generation=generation+1,revision=revision+1`,
        [sessionId,Number(paused)]);
      if (paused) {
        // The runtime has fenced the lane and awaited its queued admissions.
        // Release only never-started live reservations in this same commit.
        store.db.run(`UPDATE agent_operations SET source_json=json_remove(source_json,'$.liveDispatchReserved')
          WHERE session_id=? AND kind='user' AND status='queued' AND started_at IS NULL
            AND json_extract(source_json,'$.liveDispatchReserved')=1
            AND operation_id IN (SELECT operation_id FROM pending_user_messages WHERE session_id=?)`, [sessionId,sessionId]);
      } else {
        requests.wakeQueued(sessionId);
      }
      store.scheduleSave();
      store.notifyTimelineDirty(sessionId);
      return { ...current, paused, generation: current.generation + 1, revision: current.revision + 1 };
    },
    endMessageReceiptWait({ sessionId, operationId }) {
      const task = store.getAgentTask(operationId);
      if (!task || task.sessionId !== sessionId || task.kind !== "user" || !isDirectUserMessageSource(task.source?.type)) return null;
      if (task.status === "failed" && task.source?.dispatchBlock?.code === "RECEIPT_WAIT_ENDED") return task;
      if (!["running", "queued"].includes(task.status) || !awaitingDispatchReceipt(task) || task.targetTurnId) return null;
      const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? operationId);
      const pending = delivery?.status === "dispatching" && task.executionEvidence.restartRecovery.reason === "PROVIDER_DISPATCH_TIMEOUT";
      if (!delivery || delivery.sessionId !== sessionId || (!pending && delivery.status !== "failed") || delivery.providerTurnId
          || delivery.providerAcknowledgedAt || store.hasUnsettledSessionTurn(sessionId)) return null;
      const message = "已结束等待。原消息是否送达仍未知，如需重发请手动发送。";
      if (pending) store.updateMessageDelivery(delivery.deliveryId, { status: "failed", lastError: message });
      const ended = store.updateAgentTask(operationId, { status: "failed", lastError: message, source: { ...task.source,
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
      if (session.workerSessionId && requests.accepts({sessionId, logicalSessionId: logical.logicalSessionId}, task.source)) return false;
      if (!policy(task, supportsNoTools, session, logical).allowed) return false;
      return { busy: hasPendingWork(session) };
    },
    admitUserMessage(input, options = {}) {
      return messageDomainHandlers.admitUserMessage(store, input, options, options.claimIdle || options.requireBoundRole ? (session, logical) => {
        return idleAdmission(input, session, logical, options.claimIdle, options.supportsNoTools);
      } : null);
    },
    releaseLiveQueuedMessage(sessionId, operationId) {
      const task = store.getAgentTask(operationId);
      if (task?.sessionId !== sessionId || task.status !== "queued" || !task.source.liveDispatchReserved) return false;
      const {liveDispatchReserved, ...source} = task.source;
      store.updateAgentTask(operationId, {source});
      return true;
    },
    projectLiveMessageStart(sessionId, operationId, startedAt) {
      const pending = store.getAgentTask(operationId);
      if (pending?.sessionId !== sessionId || pending.status !== "queued" || !pending.source?.liveDispatchReserved || attempted(pending))
        throw new Error("Live message projection no longer owns the pending task.");
      const delivery = store.getMessageDeliveryForMessage(operationId);
      if (delivery?.status !== "queued" || !store.claimAgentTask(operationId))
        throw new Error("Live message projection could not start its task.");
      const {liveDispatchReserved, ...source} = pending.source;
      const task = store.updateAgentTask(operationId, { startedAt, source: { ...source, runtimeDispatchAttempted: true } });
      if (startQueueMessage(store, task, startedAt)) requests.wakeQueued(sessionId);
      store.updateMessageDelivery(delivery.deliveryId, { status: "dispatching", attemptCount: 1, lastAttemptAt: startedAt });
      return { task };
    },
    projectLiveMessageEnd(sessionId, operationId, bindingId, turnId, status) {
      const task = store.getAgentTask(operationId);
      const delivery = store.getMessageDeliveryForMessage(operationId);
      if (task?.sessionId !== sessionId || delivery?.bindingId !== bindingId || delivery.providerTurnId !== turnId
          || task.targetTurnId !== turnId || !terminalStatuses.has(status)) throw new Error("Live terminal identity mismatch.");
      if (task.status === "running") {
        const updated = store.updateAgentTask(operationId, { status });
        emit("AgentWorkCompleted", updated);
      }
      if (!terminalStatuses.has(delivery.status)) store.updateMessageDelivery(delivery.deliveryId, { status });
    },
    readRuntimeQueueSnapshot(sessionId, operationIds = [], includePredecessors = false) {
      if (!Array.isArray(operationIds) || operationIds.length > 1000) throw new Error('Runtime queue pages are bounded to 1000 operations.');
      const session = store.getSession(sessionId), logical = store.getLogicalSessionByLegacySessionId(sessionId);
      const running = store.getRunningAgentTaskForSession(sessionId);
      const prior = includePredecessors ? store.selectAll(`SELECT * FROM agent_operations
        WHERE session_id=? AND status='queued' AND COALESCE(json_extract(source_json,'$.liveDispatchReserved'),0)=0
        ORDER BY priority DESC,created_at,operation_id LIMIT 1000`, [sessionId]) : [];
      const rows = operationIds.length ? store.selectAll(`SELECT * FROM agent_operations
        WHERE session_id=? AND status='queued' AND operation_id IN (${operationIds.map(() => '?').join(',')})
        ORDER BY CASE WHEN json_extract(source_json,'$.coordinationPurpose')='parent_report' THEN 1 ELSE 0 END,
          priority DESC,created_at ASC,operation_id ASC`, [sessionId, ...operationIds]) : [];
      const head = prior.length || rows.length ? queueHead(store,sessionId) : null;
      return { session, logical, boundAgent: core.getAgentForSession(sessionId), running,
        ...(includePredecessors && { priorUnsettled: store.hasUnsettledSessionTurn(sessionId) ||
          Boolean(store.selectOne("SELECT 1 FROM message_deliveries WHERE session_id=? AND status IN ('dispatching','accepted','processing') LIMIT 1", [sessionId])) }),
        receiptTurnId: recoveredReceiptTurn(running),
        terminal: running ? store.terminalTurnForAgentWork(running) : null,
        queued: [...new Map([...prior, ...rows].map(row => [row.operation_id, row])).values()].map(agentOperationFromRow),
        queuePaused: Boolean(head?.paused), queueHead:head?.operation_id ?? null,
        runIdentity: runtimeQueueRunIdentity(session, logical) };
    },
    // Internal to the worker. A null decision means the mailbox may need to
    // reroute work. Re-read and authorize it inside the normal write command.
    probeRuntimeQueueDecision(expected, supportsNoTools = false) {
      const task = match(expected);
      if (!task) return { task: null, decision: dispatchBlocked('OPERATION_CHANGED') };
      const decision = policy(task, supportsNoTools, undefined, undefined, undefined, true);
      return decision ? { task, decision } : null;
    },
    decideRuntimeQueueOperation(expected, supportsNoTools = false) {
      const task = match(expected);
      return task ? { task, decision: policy(task, supportsNoTools) } : { task: null, decision: dispatchBlocked('OPERATION_CHANGED') };
    },
    probeRuntimeQueueBlock(expected, reason) {
      const task = match(expected);
      if (!blockChange(task, reason)) return { value: task };
    },
    recordRuntimeQueueBlock(expected, reason) { return block(match(expected), reason); },
    rerouteRuntimeQueueOperation(expected, target) {
      const task = match(expected);
      if (!task || task.status !== 'queued' || attempted(task) || awaitingDispatchReceipt(task)) return null;
      const logical = store.getLogicalSession(target.sessionId);
      if (logical?.legacySessionId !== target.providerSessionId || logical?.activeBinding?.state !== 'active') return null;
      return store.updateAgentTask(task.operationId, { sessionId: target.providerSessionId,
        source: { ...task.source, recipientSessionId: target.sessionId } });
    },
    recoverRuntimeQueueOperation(expected, observedRun) {
      let task = match(expected);
      if (!task || task.status !== 'running') return null;
      const receiptTurnId = recoveredReceiptTurn(task);
      if (receiptTurnId) {
        const { dispatchBlock, ...source } = task.source;
        task = store.updateAgentTask(task.operationId, { targetTurnId: receiptTurnId, source, lastError: null });
      }
      const terminal = store.terminalTurnForAgentWork(task);
      if (terminal) {
        task = store.updateAgentTask(task.operationId, { status: terminal.status, lastError: terminal.failure?.message ?? null,
          ...(terminal.status === 'cancelled' && task.executionEvidence?.manualChildStop?.actor === 'user'
            ? { cancellation: { actor: 'user', reason: 'CHILD_PAUSED_BY_USER' } } : {}) });
        emit('AgentWorkCompleted', task); noteContinuation('recordWorkspaceContinuationSettled', task); return task;
      }
      if (receiptTurnId || awaitingDispatchReceipt(task)) {
        if (receiptTurnId) emit("AgentWorkStarted", task);
        return task;
      }
      if (observedRun !== runtimeQueueRunIdentity(store.getSession(task.sessionId), store.getLogicalSessionByLegacySessionId(task.sessionId))) return null;
      if (dispatchPhase(task.source, task.targetTurnId, task.executionEvidence) !== "claimed")
        return holdForProviderReceipt(task);
      task = store.updateAgentTask(task.operationId, { status: 'queued', startedAt: null, targetTurnId: null,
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
      const claimed = store.claimAgentTask(task.operationId);
      return claimed ? markDispatchIntent(claimed) : null;
    },
    claimRuntimeQueueOperation(expected, supportsNoTools = false) {
      const task = match(expected);
      if (!task || task.status !== 'queued') return null;
      const decision = policy(task, supportsNoTools);
      if (!decision.allowed) { block(store.getAgentTask(task.operationId), decision); return null; }
      // Mailbox policy may retarget or settle an operation while reconciling it.
      if (!match(expected)) return null;
      return store.claimAgentTask(task.operationId);
    },
    prepareRuntimeQueueDispatch(expected, { observedRun, reconciledIdle = false, hostDecision = null, supportsNoTools = false } = {}) {
      let task = match(expected);
      if (!task || task.status !== 'running'
          || dispatchPhase(task.source, task.targetTurnId, task.executionEvidence) !== "claimed") return null;
      const session = store.getSession(task.sessionId), logical = store.getLogicalSessionByLegacySessionId(task.sessionId);
      const decision = policy(task, supportsNoTools, session, logical);
      const changed = runtimeQueueRunIdentity(session, logical) !== observedRun;
      if (changed || !decision.allowed || hostDecision?.allowed === false || (sessionHasActiveRun(session) && !reconciledIdle)) {
        const reason = decision.kind === "rejected" ? decision : hostDecision?.allowed === false
          ? hostDecision : decision.allowed ? dispatchBlocked("SESSION_STATE_CHANGED") : decision;
        // A terminal rejection releases the claim in one update. Only a
        // temporary hold should put this operation back into the queue.
        if (reason.kind !== "rejected") task = store.updateAgentTask(task.operationId, { status: 'queued', startedAt: null });
        return { prepared: false, task: block(task, reason) };
      }
      task = match(expected);
      if (!task) return null;
      // Only classify errors before the intent write. A store failure or a
      // lost acknowledgement must still roll back or follow receipt recovery.
      try {
        mailbox?.validateOperation(task);
      } catch (error) {
        const retired = task.source?.checklistContinuation && error.code === "CHECKLIST_CONTINUATION_RETIRED";
        const revoked = task.source?.type === "scheduled_session_task" &&
          ["AUTOMATION_RUN_TIMEOUT", "MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED", "AUTHORIZATION_REVOKED"].includes(error.code);
        if (!retired && !revoked) throw error;
        return { prepared: false, task: block(task, dispatchBlocked(error.code, "rejected", retired ? error.message : null)) };
      }
      return { prepared: true, task: markDispatchIntent(task) };
    },
    settleRuntimeQueueDispatch(expected, outcome) {
      let task = match(expected, false);
      if (!task || task.status !== 'running') return null;
      const phase = dispatchPhase(task.source, task.targetTurnId, task.executionEvidence);
      if (phase === "claimed" && (outcome.state === "unknown" || outcome.state === "started")) return null;
      if (outcome.state === 'unknown') return holdForProviderReceipt(task, outcome.message, outcome);
      if (outcome.state === 'started') {
        if (!outcome.turnId) return null;
        if (task.targetTurnId && task.targetTurnId !== outcome.turnId) return null;
        // A receipt or an early Provider event usually bound this Turn already.
        if (!task.targetTurnId || task.lastError != null || awaitingDispatchReceipt(task))
          task = store.updateAgentTask(task.operationId, { targetTurnId: outcome.turnId, lastError: null });
        emit('AgentWorkStarted', task); noteContinuation('recordWorkspaceContinuationStarted', task); notify(task); return task;
      }
      if (task.targetTurnId || awaitingDispatchReceipt(task)) return null;
      if (!['not_dispatched', 'failed'].includes(outcome.state)) throw new Error('Unsupported runtime queue outcome.');
      const { runtimeDispatchAttempted, mailboxDispatchAttempted, ...source } = task.source ?? {};
      const retry = outcome.state === 'not_dispatched';
      if (!retry && task.kind === 'collaboration' && source.type === 'session_channel' && outcome.code === 'CHANNEL_PREPARATION_FAILED') {
        const message = redactInlineSecrets(outcome.message ?? outcome.code).slice(0, 1200);
        if (task.deliveryId !== source.deliveryId || !failUnsubmittedChannel(store.db, task.operationId, source, message, new Date().toISOString()))
          return holdForProviderReceipt(task, "协作消息的投递结果尚未确认，等待原回执。");
        return block({ ...task, source }, dispatchBlocked(outcome.code, 'rejected', message));
      }
      if (outcome.unsentDeliveryId) {
        const delivery = store.getMessageDeliveryForMessage(task.source?.messageId ?? task.operationId);
        if (delivery?.deliveryId !== outcome.unsentDeliveryId || delivery.sessionId !== task.sessionId ||
            delivery.status !== 'dispatching' || delivery.providerTurnId || delivery.providerAcknowledgedAt)
          return holdForProviderReceipt(task, '正在确认消息投递结果。');
        // Release the exact unsent claim. beginMessageDispatch refuses queued
        // deliveries that still carry evidence of an earlier attempt.
        store.updateMessageDelivery(delivery.deliveryId, retry
          ? { status: 'queued', attemptCount: 0, lastAttemptAt: null, lastError: null }
          : { status: 'failed', lastError: outcome.message });
      }
      task = store.updateAgentTask(task.operationId, { status: retry ? 'queued' : 'running',
        startedAt: retry ? null : task.startedAt, source });
      return block(task, dispatchBlocked(outcome.code ?? 'DISPATCH_FAILED', retry ? (outcome.kind ?? 'waiting') : 'rejected', outcome.message));
    }
  };
}
