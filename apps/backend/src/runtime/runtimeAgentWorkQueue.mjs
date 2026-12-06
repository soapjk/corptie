import { isInteractiveClientMessage } from "../application/conversationMessage.mjs";
import { awaitingDispatchReceipt } from '../utils/dispatchDecision.mjs';
import { logError } from "../utils/errorDiagnostics.mjs";
import { dispatchReady, dispatchBlocked } from "../utils/dispatchDecision.mjs";
import { agentWorkPreDeliveryRetryDecision } from "../utils/agentWorkQueue.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { normalizeSessionMessageLatencyTrace, logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";

// Runtime membership is local. Ownership, policy, dispatch intent and outcomes
// are fixed transactional commands in the database Worker.
export function createRuntimeAgentWorkQueue({
  store, sessionChannelService,
  inspectCollaborationSession,
  scheduleAgentWorkDrain, dispatchSessionChannelDelivery, sendUnifiedSessionMessage,
  syncSessionChannelDeliveriesIntoAgentWorkQueue,
  channelMailbox, sessionMailbox, providerDispatchDecision = () => dispatchReady(),
  isWorkspaceMutationActive = () => false, inspectWorkspaceDispatchBlocker = null
}) {
  const draining = new Set(), queuedBySession = new Map(), retries = new Map(), timers = new Map();
  // A claimed operation is no longer queued, but its Session must remain
  // observable until a durable outcome releases it. This is recovery interest,
  // never permission to dispatch the operation again.
  const selectedModes = new Map();
  const pendingSettlements = new Map();
  const watchedSessions = new Set();
  function registerRuntimeQueuedWork(sessionId, taskId, selectedMode) {
    if (!sessionId || !taskId) return;
    if (typeof selectedMode === "boolean") selectedModes.set(taskId, selectedMode);
    const ids = queuedBySession.get(sessionId) ?? new Set();
    ids.add(taskId); queuedBySession.set(sessionId, ids);
  }
  function forgetRuntimeQueuedWork(sessionId, taskId) {
    selectedModes.delete(taskId);
    const ids = queuedBySession.get(sessionId);
    if (!ids) return;
    ids.delete(taskId); if (!ids.size) queuedBySession.delete(sessionId);
  }
  function moveRuntimeQueuedWork(from, to, taskId) {
    forgetRuntimeQueuedWork(from, taskId); registerRuntimeQueuedWork(to, taskId);
  }
  async function snapshot(sessionId) {
    const ids = [...(queuedBySession.get(sessionId) ?? [])];
    // Each RPC is bounded; no global scan or unbounded IN clause can hold the writer.
    const pages = [];
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 1000) {
      pages.push(await store.readRuntimeQueueSnapshot(sessionId, ids.slice(offset, offset + 1000)));
    }
    const result = pages.at(-1);
    if (result.running) watchedSessions.add(sessionId);
    else watchedSessions.delete(sessionId);
    result.queued = pages.flatMap(page => page.queued).sort((a, b) =>
      Number(a.source?.coordinationPurpose === 'parent_report') - Number(b.source?.coordinationPurpose === 'parent_report')
      || b.priority - a.priority || String(a.createdAt).localeCompare(String(b.createdAt)) || a.taskId.localeCompare(b.taskId));
    const active = new Set(result.queued.map(task => task.taskId));
    for (const id of ids) if (!active.has(id)) forgetRuntimeQueuedWork(sessionId, id);
    return result;
  }
  async function runtimeQueuePosition(sessionId, taskId, { newlyAdmitted = false } = {}) {
    if (!queuedBySession.get(sessionId)?.has(taskId)) return 0;
    if (newlyAdmitted && queuedBySession.get(sessionId).size === 1) return 1;
    return (await snapshot(sessionId)).queued.findIndex(task => task.taskId === taskId) + 1;
  }
  async function hostDecision(task, state) {
    const provider = await providerDispatchDecision(task, state.session);
    if (!provider.allowed) return provider;
    const blocker = inspectWorkspaceDispatchBlocker
      ? await inspectWorkspaceDispatchBlocker(task.sessionId, task)
      : await isWorkspaceMutationActive(task.sessionId, task) ? { reason: 'WORKTREE_MUTATION_IN_PROGRESS' } : null;
    return blocker ? { ...dispatchBlocked(blocker.reason, 'waiting', blocker.message), supportsNoTools: provider.supportsNoTools }
      : provider;
  }
  async function block(task, decision) {
    const previous = task.source?.dispatchBlock;
    if (task.status === "queued" && !task.source?.mailboxMessageId && previous && decision.kind !== "rejected"
      && previous.kind === decision.kind && previous.code === decision.code
      && previous.message === (decision.message ?? decision.code)
      && previous.instructionId === decision.instructionId && previous.sessionId === decision.sessionId) return task;
    const current = await store.recordRuntimeQueueBlock(task, decision);
    if (current && current.status !== 'queued' && current.status !== 'running') forgetRuntimeQueuedWork(task.sessionId, task.taskId);
    return current;
  }
  async function wait(state, reason) {
    for (const task of state.queued) {
      const host = await hostDecision(task, state);
      const checked = host.allowed ? await store.decideRuntimeQueueOperation(task, host.supportsNoTools === true) : { task, decision: host };
      if (checked.task) await block(checked.task, checked.decision.allowed ? reason : checked.decision);
    }
  }
  async function inspect(sessionId, state) {
    try { return await inspectCollaborationSession(sessionId); }
    catch (error) { await wait(state, dispatchBlocked(error.code ?? 'SESSION_STATE_UNAVAILABLE', 'blocked', error.message)); throw error; }
  }
  async function route(task) {
    if (task.kind !== 'collaboration') return { task, route: null };
    if (task.source?.type !== 'session_channel') {
      await block(task, dispatchBlocked('DELIVERY_TYPE_RETIRED', 'rejected'));
      return null;
    }
    const envelope = await sessionChannelService.getDeliveryEnvelope(task.deliveryId);
    if (!envelope) {
      await block(task, dispatchBlocked('CHANNEL_DELIVERY_ENVELOPE_MISSING',
        'rejected', `Delivery ${task.deliveryId} no longer has an envelope.`)); return null;
    }
    let resolved;
    try {
      resolved = await sessionChannelService.resolveDeliveryRoute(task.deliveryId);
    } catch (error) {
      // A failed route lookup has not dispatched anything. Persist a refusal,
      // but do not overwrite a delivery whose result became uncertain meanwhile.
      if (error.outcome === 'unknown') throw error;
      await sessionChannelService.updateDelivery(task.deliveryId, {
        status: 'failed', incrementAttempt: true, nextAttemptAt: null, lastError: error.message });
      await block(task, dispatchBlocked(error.code ?? 'RECIPIENT_ROUTE_FAILED', 'rejected', error.message)); return null;
    }
    if (resolved.providerSessionId !== task.sessionId) {
      const moved = await store.rerouteRuntimeQueueOperation(task, resolved);
      if (moved) {
        moveRuntimeQueuedWork(task.sessionId, moved.sessionId, task.taskId);
        scheduleAgentWorkDrain(moved.sessionId, null, task.taskId);
      }
      return null;
    }
    return { task, route: resolved };
  }
  async function admitActiveUserMessage(input, reference, assertBindingCurrent, superAgentEnabled) {
    const session = reference.metadata.session;
    const sessionId = session.id;
    if (draining.has(sessionId) || queuedBySession.has(sessionId) || watchedSessions.has(sessionId)
        || pendingSettlements.has(sessionId)) return store.admitUserMessage(input, { requireBoundRole: true });
    draining.add(sessionId);
    let dispatch, projectionFailed = false;
    try {
      const task = { kind: "user", sessionId, taskId: input.messageId, agentId: input.agentId, source: input.source, text: input.text };
      const host = await hostDecision(task, { session });
      if (!host.allowed) return await store.admitUserMessage(input, { requireBoundRole: true });
      let projection;
      const onReserved = ({ task, delivery, directUserIntentContext }) => {
        if (dispatch) return;
        const assertCurrent = () => {
          if (projectionFailed) throw Object.assign(new Error("The message reservation was lost."),
            { code: "COMMAND_OUTCOME_UNCERTAIN", dispatchState: "not_sent" });
          assertBindingCurrent();
        };
        dispatch = dispatchClaimed(task, null, { reference, delivery, directUserIntentContext, superAgentEnabled,
          assertBindingCurrent: assertCurrent, projection }).catch(error => {
          logError("agent-work.active-dispatch", error, { sessionId, taskId: task.taskId });
        });
      };
      // The writer owns the exclusive claim before notifying us. Its remaining
      // work (timeline, event and receipt commit) can run alongside the Provider.
      projection = store.command("admitUserMessage",
        [input, { claimIdle: true, supportsNoTools: host.supportsNoTools === true }], { onReserved });
      return await projection;
    } catch (error) {
      projectionFailed = true;
      if (dispatch) {
        const uncertain = Object.assign(new Error("The message may already have reached the Provider."),
          { code: "COMMAND_OUTCOME_UNCERTAIN", dispatchState: "unknown" });
        throw uncertain;
      }
      throw error;
    } finally {
      if (dispatch) dispatch.finally(() => draining.delete(sessionId));
      else draining.delete(sessionId);
    }
  }
  async function drainAgentWork(sessionId) {
    if (draining.has(sessionId)) return;
    draining.add(sessionId);
    try {
      let result;
      do {
        result = await drain(sessionId);
      } while (result === 'retired');
    } finally { draining.delete(sessionId); }
  }
  async function settleFailure(sessionId, pending) {
    const { claimed, outcome, retryCount } = pending;
    let result;
    try { result = await store.settleRuntimeQueueDispatch(claimed, outcome); }
    catch (writeError) {
      if (writeError.outcome !== 'not_submitted') pendingSettlements.delete(sessionId);
      throw writeError;
    }
    pendingSettlements.delete(sessionId);
    if (result?.status === 'queued') {
      retries.set(claimed.taskId, retryCount);
      registerRuntimeQueuedWork(sessionId, claimed.taskId);
    } else retries.delete(claimed.taskId);
    return result;
  }
  async function drain(sessionId) {
    const pending = pendingSettlements.get(sessionId);
    if (pending) { await settleFailure(sessionId, pending); return; }
    let state = await snapshot(sessionId);
    if (state.running) {
      if (awaitingDispatchReceipt(state.running) && !state.terminal && !state.receiptTurnId) {
        await wait(state, dispatchBlocked('PREVIOUS_MESSAGE_RECEIPT_PENDING', 'waiting', '上一条消息的投递结果未知，可在原消息上结束等待。'));
        return;
      }
      // An acknowledged external intent without a Turn is not an idle claim.
      // Reconcile its persisted evidence even if the Provider cannot be probed;
      // the Worker retains it as unknown and never authorizes a replay.
      const unconfirmedIntent = !state.running.targetTurnId && Boolean(
        state.running.source?.runtimeDispatchAttempted || state.running.source?.mailboxDispatchAttempted
        || state.running.source?.batchId);
      const live = state.terminal || state.receiptTurnId || unconfirmedIntent ? 'idle' : await inspect(sessionId, state);
      if (!['idle', 'stopped'].includes(live)) { await wait(state, dispatchBlocked(live === 'running' ? 'SESSION_BUSY' : 'SESSION_STATE_UNAVAILABLE')); return; }
      const recovered = await store.recoverRuntimeQueueOperation(state.running, state.runIdentity);
      if (recovered?.status === 'queued') registerRuntimeQueuedWork(sessionId, recovered.taskId);
      return;
    }
    if (!state.boundAgent) { await wait(state, dispatchBlocked('SESSION_ROLE_UNBOUND', 'blocked')); return; }
    let next = null, claimed = null, host;
    for (const candidate of state.queued) {
      host = await hostDecision(candidate, state);
      if (host.allowed && isInteractiveClientMessage(candidate)
          && !sessionHasActiveRun(state.session)) {
        claimed = await store.claimIdleUserDispatch(candidate, state.runIdentity, host.supportsNoTools === true);
        if (claimed) { next = claimed; break; }
        continue;
      }
      const checked = host.allowed ? await store.decideRuntimeQueueOperation(candidate, host.supportsNoTools === true) : { task: candidate, decision: host };
      if (!checked.task) continue;
      if (checked.decision.allowed) { next = checked.task; break; }
      await block(checked.task, checked.decision);
    }
    if (!next) return;
    const routed = await route(next);
    if (!routed) return;
    const latencyTrace = normalizeSessionMessageLatencyTrace(next.source?.latencyTrace ?? {}, { sessionId, traceId: next.source?.syncClientMessageId });
    logSessionMessageLatency(latencyTrace, 'task_dequeued');
    if (!claimed) {
      if (sessionHasActiveRun(state.session)) {
        const live = await inspect(sessionId, state);
        if (!['idle', 'stopped'].includes(live)) { await wait(state, dispatchBlocked(live === 'running' ? 'SESSION_BUSY' : 'SESSION_STATE_UNAVAILABLE')); return; }
      }
      if (next.source?.type === 'session_channel' && channelMailbox) {
        const waitMs = await channelMailbox.waitMs(next.deliveryId, next.taskId);
        if (waitMs > 0) {
          await block(next, dispatchBlocked('CHANNEL_BATCH_WAIT'));
          if (!timers.has(sessionId)) {
            const timer = setTimeout(() => { timers.delete(sessionId); scheduleAgentWorkDrain(sessionId); }, waitMs);
            timer.unref?.(); timers.set(sessionId, timer);
          }
          return;
        }
      }
      const timer = timers.get(sessionId);
      if (timer) { clearTimeout(timer); timers.delete(sessionId); }
      host = await hostDecision(next, state);
      if (!host.allowed) { await block(next, host); return; }
      claimed = await store.claimRuntimeQueueOperation(next, host.supportsNoTools === true);
      if (!claimed) return;
      watchedSessions.add(sessionId);
      // Recheck after the asynchronous claim. The final command compares the
      // entire run/binding observation and current mailbox/Git policy atomically.
      state = await snapshot(sessionId);
      let idle = false;
      if (sessionHasActiveRun(state.session)) {
        try { idle = ['idle', 'stopped'].includes(await inspect(sessionId, state)); }
        catch { /* The acknowledged claim is released below without dispatch. */ }
      }
      host = await hostDecision(claimed, state);
      const prepared = await store.prepareRuntimeQueueDispatch(claimed, { observedRun: state.runIdentity,
        reconciledIdle: idle, hostDecision: host, supportsNoTools: host.supportsNoTools === true });
      if (!prepared?.prepared) {
        if (prepared?.task?.status === 'failed' && prepared.task.source?.dispatchBlock?.code === 'CHECKLIST_CONTINUATION_RETIRED') {
          forgetRuntimeQueuedWork(sessionId, claimed.taskId);
          return 'retired';
        }
        if (prepared?.task?.status === 'queued') registerRuntimeQueuedWork(sessionId, prepared.task.taskId);
        return;
      }
      claimed = prepared.task;
    }
    return dispatchClaimed(claimed, routed.route);
  }
  async function dispatchClaimed(claimed, deliveryRoute = null, activeAdmission = null) {
    const sessionId = claimed.sessionId;
    const latencyTrace = normalizeSessionMessageLatencyTrace(claimed.source?.latencyTrace ?? {}, { sessionId, traceId: claimed.source?.syncClientMessageId });
    watchedSessions.add(sessionId);
    const selectedMode = selectedModes.get(claimed.taskId);
    forgetRuntimeQueuedWork(sessionId, claimed.taskId);
    logSessionMessageLatency(latencyTrace, 'task_claimed');
    try {
      let turnId = null;
      if (claimed.kind === 'collaboration') {
        const delivered = await dispatchSessionChannelDelivery(claimed.deliveryId, deliveryRoute);
        if (delivered?.status !== 'delivered') {
          const knownWaiting = ['pending', 'queued'].includes(delivered?.status);
          const result = await store.settleRuntimeQueueDispatch(claimed, {
            state: knownWaiting ? 'not_dispatched' : delivered?.status === 'failed' ? 'failed' : 'unknown',
            code: 'CHANNEL_DELIVERY_WAIT', message: delivered?.lastError ?? '通道投递结果等待确认。' });
          if (result?.status === 'queued') registerRuntimeQueuedWork(sessionId, result.taskId);
          return;
        }
        turnId = delivered.targetTurnId;
      } else {
        const response = await sendUnifiedSessionMessage(claimed.sessionId, claimed.source?.messageContent ?? claimed.text,
          claimed.source, { fromAgentWorkQueue: true, agentTask: claimed, selectedMode, latencyTrace, ...(activeAdmission && { activeAdmission }) });
        turnId = response.result?.turnId ?? response.result?.turn?.id ?? null;
      }
      await store.settleRuntimeQueueDispatch(claimed, { state: 'started', turnId });
      retries.delete(claimed.taskId);
    } catch (error) {
      logError('agent-work.dispatch', error, { sessionId, taskId: claimed.taskId, stage: error.stage ?? 'dispatch', messageId: claimed.source?.messageId ?? claimed.taskId });
      if (error.dispatchState !== 'not_sent' && (error.committed === true || error.outcome === 'unknown')) {
        // The intent is already durable. Never issue a compensating failure or
        // replay after a lost write acknowledgment.
        retries.delete(claimed.taskId); throw error;
      }
      const retry = agentWorkPreDeliveryRetryDecision({ errorCode: error.code, targetTurnId: claimed.targetTurnId,
        previousRetryCount: retries.get(claimed.taskId) ?? 0, maxRetries: 3 });
      const knownUnsent = ['not_dispatched', 'not_sent'].includes(error.dispatchState)
        || ['SESSION_BUSY', 'WORKSPACE_INSPECTION_TRANSIENT'].includes(error.code);
      const pause = error.code === 'PROVIDER_DISABLED' && knownUnsent;
      const shouldRetry = !isInteractiveClientMessage(claimed) && !error.dispatchAttempted && knownUnsent && (pause || retry.shouldRetry);
      const message = error.stage === 'context_assembly' ? '准备消息上下文失败：' + error.message : error.message;
      const outcome = { state: shouldRetry ? 'not_dispatched' : knownUnsent ? 'failed' : 'unknown',
        code: error.code, message, kind: pause ? 'paused' : 'waiting', unsentDeliveryId: error.unsentDeliveryId ?? (knownUnsent && activeAdmission ? activeAdmission.delivery.deliveryId : undefined) };
      const pending = { claimed, outcome, retryCount: retry.retryCount };
      pendingSettlements.set(sessionId, pending);
      try {
        await settleFailure(sessionId, pending);
      } catch (writeError) {
        logError('agent-work.dispatch.settlement', writeError, { sessionId, taskId: claimed.taskId, stage: 'settlement' });
        throw error;
      }
      if (!shouldRetry) throw error;
    }
  }
  let discoveryFlight = null, lastDiscoveryAt = 0;
  async function discover() {
    await sessionMailbox?.syncQueuedOperations(registerRuntimeQueuedWork);
    await syncSessionChannelDeliveriesIntoAgentWorkQueue();
  }
  async function tickAgentWorkQueue({ forceDiscovery = true } = {}) {
    const sessions = () => [...new Set([...queuedBySession.keys(), ...watchedSessions])];
    const drains = Promise.all(sessions().map(drainAgentWork));
    if (!discoveryFlight && (forceDiscovery || Date.now() - lastDiscoveryAt >= 30_000)) {
      lastDiscoveryAt = Date.now(); const flight = discover(); discoveryFlight = flight;
      flight.finally(() => { if (discoveryFlight === flight) discoveryFlight = null; }).catch(() => {});
    }
    await Promise.all([drains, discoveryFlight]);
    await Promise.all(sessions().map(drainAgentWork));
  }
  return { admitActiveUserMessage, registerRuntimeQueuedWork, forgetRuntimeQueuedWork, moveRuntimeQueuedWork,
    runtimeQueuePosition, drainAgentWork, tickAgentWorkQueue };
}
