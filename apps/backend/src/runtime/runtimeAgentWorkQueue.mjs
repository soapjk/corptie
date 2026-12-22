import { isInteractiveClientMessage, isUserConversation, userMessageWaitDecision } from "../application/conversationMessage.mjs";
import { persistProviderFact } from "../application/persistProviderFact.mjs";
import { writeConversationFact } from "../application/conversationPersistence.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import { dispatchReady, dispatchBlocked, dispatchPhase } from "../utils/dispatchDecision.mjs";
import { agentWorkPreDeliveryRetryDecision } from "../utils/agentWorkQueue.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { normalizeSessionMessageLatencyTrace, logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";

// Runtime membership is local. Ownership, policy, dispatch intent and outcomes
// are fixed transactional commands in the database Worker.
export function createRuntimeAgentWorkQueue({
  maintenance,
  store, hasDispatchContext, sessionChannelService, publishLiveTerminal = () => {},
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
  const waitingForContext = new Set();
  const nextReceiptPolicyCheck = new Map();
  function contextPublished(sessionId) {
    if (waitingForContext.delete(sessionId)) scheduleAgentWorkDrain(sessionId);
  }
  // Park only observed user operations. The periodic recovery tick must
  // still see unrelated work, without rereading every paused message.
  const parked = new Map();
  const selectedModes = new Map();
  const pendingSettlements = new Map();
  const watchedSessions = new Set();
  function registerRuntimeQueuedWork(sessionId, operationId, selectedMode) {
    if (!sessionId || !operationId) return;
    if (typeof selectedMode === "boolean") selectedModes.set(operationId, selectedMode);
    const ids = queuedBySession.get(sessionId) ?? new Set();
    ids.add(operationId); queuedBySession.set(sessionId, ids);
  }
  function forgetRuntimeQueuedWork(sessionId, operationId) {
    nextReceiptPolicyCheck.delete(operationId);
    selectedModes.delete(operationId);
    const held = parked.get(sessionId);
    if (held?.delete(operationId) && !held.size) parked.delete(sessionId);
    const ids = queuedBySession.get(sessionId);
    if (!ids) return;
    ids.delete(operationId); if (!ids.size) queuedBySession.delete(sessionId);
  }
  function moveRuntimeQueuedWork(from, to, operationId) {
    forgetRuntimeQueuedWork(from, operationId); registerRuntimeQueuedWork(to, operationId);
  }
  async function snapshot(sessionId) {
    const ids = [...(queuedBySession.get(sessionId) ?? [])];
    // Each RPC is bounded; no global scan or unbounded IN clause can hold the writer.
    const pages = [];
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 1000) {
      const page = ids.slice(offset, offset + 1000);
      pages.push(offset === 0 && liveSessions.get(sessionId)?.waitingForPrior
        ? await store.readRuntimeQueueSnapshot(sessionId, page, true)
        : await store.readRuntimeQueueSnapshot(sessionId, page));
    }
    const result = pages[0];
    if (result.running) watchedSessions.add(sessionId);
    else watchedSessions.delete(sessionId);
    result.queued = pages.flatMap(page => page.queued).sort((a, b) =>
      Number(a.source?.coordinationPurpose === 'parent_report') - Number(b.source?.coordinationPurpose === 'parent_report')
      || b.priority - a.priority || String(a.createdAt).localeCompare(String(b.createdAt)) || a.operationId.localeCompare(b.operationId));
    const active = new Set(result.queued.map(task => task.operationId));
    for (const id of ids) if (!active.has(id)) forgetRuntimeQueuedWork(sessionId, id);
    return result;
  }
  async function runtimeQueuePosition(sessionId, operationId, { newlyAdmitted = false } = {}) {
    if (!queuedBySession.get(sessionId)?.has(operationId)) return 0;
    if (newlyAdmitted && queuedBySession.get(sessionId).size === 1) return 1;
    return (await snapshot(sessionId)).queued.findIndex(task => task.operationId === operationId) + 1;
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
    if (task.status === "queued" && previous && decision.kind !== "rejected"
      && previous.kind === decision.kind && previous.code === decision.code
      && previous.message === (decision.message ?? decision.code)
      && previous.instructionId === decision.instructionId && previous.sessionId === decision.sessionId) return task;
    const current = await store.recordRuntimeQueueBlock(task, decision);
    if (current && current.status !== 'queued' && current.status !== 'running') forgetRuntimeQueuedWork(task.sessionId, task.operationId);
    return current;
  }
  async function wait(state, reason) {
    for (const task of state.queued) {
      // The snapshot includes the predecessor and its receipt. A later tick
      // still reads that snapshot, so a receipt, cancellation or new successor
      // wakes the lane without re-running the same routing checks every tick.
      if (reason.code === "PREVIOUS_MESSAGE_RECEIPT_PENDING") {
        // Re-evaluate even a stable wait periodically for changed permissions
        // or a mailbox handoff while the prior receipt remains outstanding.
        const now = performance.now();
        if (task.source?.dispatchBlock?.code === reason.code && task.source.dispatchBlock.kind === reason.kind
            && nextReceiptPolicyCheck.get(task.operationId) > now) continue;
        nextReceiptPolicyCheck.set(task.operationId, now + 30000);
      } else nextReceiptPolicyCheck.delete(task.operationId);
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
        moveRuntimeQueuedWork(task.sessionId, moved.sessionId, task.operationId);
        scheduleAgentWorkDrain(moved.sessionId, null, task.operationId);
      }
      return null;
    }
    return { task, route: resolved };
  }
  function persistLiveAdmission(lane, input, options, view) {
    // Serialize only the writes. Otherwise a successor can take the earlier
    // timestamp and queue position while its predecessor is being retried.
    const previous = options.dispatchStartedAt ? lane.tail : lane.admissions;
    const projection = writeConversationFact(store, "admitUserMessage", [input, options],
      { view, after: previous.then(() => new Promise(resolve => setImmediate(resolve))) });
    lane.admissions = projection.then(() => {}, () => {});
    return projection;
  }

  // A lane owns Provider execution until a matching terminal event. Its tail only
  // orders database projections and is never awaited to start the next Provider turn.
  const liveSessions = new Map();
  const physicalRoutes = new Map();
  const logicalLanes = new Map();

  // Ordinary work (including a turn observed after restart) has no live
  // lane. Fence its successors while the socket checks the device and
  // claims the command receipt. Never infer the target from the client.
  const storedInterrupts = new Map();
  const interruptPending = (id, logicalId) => storedInterrupts.has(id) || storedInterrupts.has(logicalId);
  async function holdStoredInterrupt(id, turnId, bindingId) {
    storedInterrupts.set(id, (storedInterrupts.get(id) ?? 0) + 1);
    let target, released = false;
    function release() {
      if (released) return;
      released = true;
      const count = storedInterrupts.get(id) - 1;
      if (count) storedInterrupts.set(id, count);
      else {
        storedInterrupts.delete(id);
        if (target?.sessionId) scheduleAgentWorkDrain?.(target.sessionId);
      }
    }
    try {
      target = await store.readSessionInterruptTarget(id, { includeRunningWork: true });
      if (target?.turnId !== turnId || (bindingId && target.bindingId !== bindingId)) {
        release();
        return null;
      }
      return { target, release, async finished() {
        const current = await store.readSessionInterruptTarget(target.sessionId, { includeRunningWork: true });
        return current?.turnId !== turnId || current.bindingId !== target.bindingId;
      } };
    } catch (error) {
      release();
      throw error;
    }
  }

  // A validated stop frame can race the terminal before the asynchronous
  // authorization / receipt lookup finishes. Temporarily reserve ONLY the
  // matching head. No queue mutation is authorized by this observation.
  function holdLiveInterrupt(sessionId, expectedTurnId, expectedBindingId) {
    const lane = liveSessions.get(sessionId) ?? logicalLanes.get(sessionId);
    const current = lane?.current;
    if (!current && expectedTurnId && store.readSessionInterruptTarget)
      return holdStoredInterrupt(sessionId, expectedTurnId, expectedBindingId);
    if (!current?.turnId || (expectedTurnId && current.turnId !== expectedTurnId)
        || (expectedBindingId && current.reference.bindingId !== expectedBindingId)) return null;
    const {logicalSessionId, bindingId, routingVersion, providerId, providerSessionId} = current.reference;
    const target = { sessionId: lane.sessionId, logicalSessionId, bindingId, routingVersion,
      providerId, providerSessionId, turnId: current.turnId };
    lane.holds++;
    let released = false;
    return { target, finished: () => lane.current !== current, release() {
      if (released) return;
      released = true;
      if (--lane.holds === 0 && !lane.current && !lane.waitingForPrior && liveSessions.get(lane.sessionId) === lane)
        advanceLive(lane, lane.tail);
    } };
  }
  const routeKey = ref => JSON.stringify([ref.providerId, ref.providerSessionId]);
  const terminalStatus = new Map([["turn.completed", "completed"], ["turn.failed", "failed"], ["turn.cancelled", "cancelled"]]);

  // Native echoes use the durable admission's message ID. Without this
  // ordering an echo can become a second user message during a writer restart.
  function liveAdmissionForEvent(event) {
    const lane = physicalRoutes.get(routeKey(event));
    const entry = lane?.projecting.get(event.turnId) ?? lane?.current;
    if (!entry || (entry.turnId && entry.turnId !== event.turnId)
        || entry.reference.bindingId !== event.bindingId || entry.reference.routingVersion !== event.routingVersion) return;
    return entry.projection;
  }

  function receiveLiveProviderEvent(providerId, providerSessionId, envelopeFor) {
    const lane = physicalRoutes.get(JSON.stringify([providerId, providerSessionId]));
    const entry = lane?.current;
    if (!entry) return;
    const event = envelopeFor(entry.reference);
    const status = terminalStatus.get(event?.type);
    if (!status || !event.turnId || event.bindingId !== entry.reference.bindingId
        || event.routingVersion !== entry.reference.routingVersion) return;
    if (!entry.turnId) entry.earlyEnds.set(event.turnId, event);
    else if (entry.turnId === event.turnId) finishLiveTurn(lane, entry, event);
    else return false;
    return true;
  }

  function advanceLive(lane, persistence) {
    lane.current = null;
    // The previous turn is over. Order the next projection after its writes,
    // but let the writer check the next claim even if those writes rolled back.
    const tail = persistence.catch(error => logError("agent-work.persist-live-turn", error, {sessionId:lane.sessionId}));
    lane.tail = tail;
    if (lane.holds || changingQueues.has(lane.sessionId) || lane.waiting[0]?.removing ||
        (pausedQueues.has(lane.sessionId) && lane.waiting.length)) return;
    const next = lane.waiting.shift();
    if (next) startLive(lane, next);
    else tail.then(() => {
      if (lane.current || lane.waiting.length || lane.tail !== tail || lane.holds || changingQueues.has(lane.sessionId)) return;
      liveSessions.delete(lane.sessionId);
      if (logicalLanes.get(lane.logicalSessionId) === lane) logicalLanes.delete(lane.logicalSessionId);
      if (physicalRoutes.get(lane.key) === lane) physicalRoutes.delete(lane.key);
      if (queuedBySession.has(lane.sessionId)) scheduleAgentWorkDrain?.(lane.sessionId);
    }).catch(() => {});
  }

  function finishLiveTurn(lane, entry, event) {
    publishLiveTerminal(entry.reference, event);
    // queued messages become visible at dispatch. Keep them after the
    // preceding answer even if both arrive in the same millisecond.
    lane.startAfter = event.receivedAt > entry.startedAt ? event.receivedAt
      : new Date(Date.parse(entry.startedAt) + 1).toISOString();
    const status = terminalStatus.get(event.type);
    // After a missing receipt only ingestion can prove the terminal outcome.
    // Do not start a second writer projection over the still-running task.
    if (entry.receiptTimedOut) return waitForStoredHead(lane, entry);
    const persisted = writeConversationFact(store, "projectLiveMessageEnd",
      [lane.sessionId, entry.task.operationId, entry.reference.bindingId, entry.turnId, status], { after: entry.finished });
    advanceLive(lane, persisted);
  }

  function waitForStoredHead(lane, entry) {
    lane.current = null;
    lane.tail = entry.finished.catch(() => {});
    lane.waitingForPrior = true;
    watchedSessions.add(lane.sessionId);
    lane.tail.then(() => scheduleAgentWorkDrain?.(lane.sessionId));
  }

  function startLive(lane, entry) {
    if (lane.holds || pausedQueues.has(lane.sessionId) || changingQueues.has(lane.sessionId) || entry.removing) {
      lane.waiting.unshift(entry);
      return;
    }
    lane.current = entry;
    const {input, reference, assertBindingCurrent, ordinaryDispatch} = entry;
    const now = new Date().toISOString();
    const startedAt = entry.startedAt = lane.startAfter >= now
      ? new Date(Date.parse(lane.startAfter) + 1).toISOString() : now;
    const item = entry.onDispatch?.(startedAt);
    const view = item && {sessionId:lane.sessionId, bindingId:reference.bindingId, routingVersion:reference.routingVersion, item};
    const claimed = {...entry.task, status:"running", startedAt,
      source:{...entry.task.source, runtimeDispatchAttempted:true}};
    const delivery = {deliveryId:input.deliveryId, sessionId:lane.sessionId, bindingId:reference.bindingId,
      routingVersion:reference.routingVersion, lastAttemptAt:startedAt, status:"dispatching"};
    const projection = entry.queued
      ? writeConversationFact(store, "projectLiveMessageStart", [lane.sessionId, claimed.operationId, startedAt],
          { view, after: Promise.all([entry.projection, lane.tail]) })
      : persistLiveAdmission(lane, {...input, createdAt:startedAt}, {dispatchStartedAt:startedAt}, view);
    entry.projection = projection;
    projection.catch(error => logError("agent-work.persist-admission", error, {sessionId:lane.sessionId,operationId:claimed.operationId}));
    const submitted = Promise.withResolvers();
    entry.finished = dispatchClaimed(claimed, null, {reference, delivery, assertBindingCurrent,
      superAgentEnabled:entry.superAgentEnabled, projection, submitted, ordinaryDispatch});
    entry.finished.catch(error => {
      submitted.reject(error);
      logError("agent-work.live-dispatch", error, {sessionId:lane.sessionId,operationId:claimed.operationId});
    });
    function bindTurn(turnId) {
      if (lane.current !== entry) return;
      entry.turnId = turnId;
      // A fast terminal may advance the live lane before SQLite recovers.
      lane.projecting.set(turnId, entry);
      const release = () => lane.projecting.delete(turnId);
      projection.then(release, release);
      const terminal = entry.earlyEnds.get(entry.turnId);
      entry.earlyEnds.clear();
      if (terminal) finishLiveTurn(lane, entry, terminal);
    }
    submitted.promise.then(result => {
      if (lane.current !== entry) return;
      entry.receiptTimedOut = result.receiptPending === true;
      if (!result.queued && (!entry.receiptTimedOut || result.turnId)) return bindTurn(result.turnId ?? result.turn?.id);
      // The durable queue now owns the head. Keep later live reservations
      // behind it until the same message has run or been cancelled.
      waitForStoredHead(lane, entry);
    }, async error => {
      if (lane.current !== entry) return;
      if (error.providerTurnId && (error.code === "COMMAND_OUTCOME_UNCERTAIN" || error.dispatchState === "unknown")) {
        entry.receiptTimedOut = true;
        bindTurn(error.providerTurnId);
        return;
      }
      if (error.dispatchState === "not_sent" || error.dispatchState === "not_dispatched") {
        advanceLive(lane, entry.finished.catch(() => {}));
        if (view) view.item = entry.onDispatch(startedAt, error);
        return;
      }
      // No Turn ID can match a live terminal. Finish writing any receipt
      // wait before the recovery tick inspects the Session. Only the stored
      // dispatcher can release a pending receipt, never replay this entry.
      await entry.finished.catch(() => {});
      if (lane.current === entry) waitForStoredHead(lane, entry);
    });
  }

  // Pause and cancellation linearize with lane.current before the first
  // await. A pending cancellation holds its place so a failed cancellation
  // cannot move the head behind its successor.
  const changingQueues = new Map(), pausedQueues = new Set();
  let switchRevision = 0;
  async function pauseForUserInterrupt(target, live) {
    const { sessionId, turnId, bindingId, routingVersion, providerSessionId, providerId } = target;
    return setMessageQueuePaused(sessionId, true, null,
      { turnId, bindingId, routingVersion, providerSessionId, providerId, live });
  }
  async function setMessageQueuePaused(sessionId, paused, generation, stop = null) {
    while (changingQueues.has(sessionId)) await changingQueues.get(sessionId);
    const gate = Promise.withResolvers();
    changingQueues.set(sessionId, gate.promise);
    switchRevision++;
    let lane = liveSessions.get(sessionId);
    try {
      if (stop && lane?.current && (lane.current.turnId !== stop.turnId
          || lane.current.reference.bindingId !== stop.bindingId)) {
        throw Object.assign(new Error("A different turn already owns the session."),
          {code: "SESSION_INTERRUPT_TARGET_CHANGED", statusCode: 409});
      }
      if (lane) {
        // A live start which already owns the lane must project before the
        // writer releases reservations. Its Provider turn keeps running.
        await Promise.allSettled([lane.current?.projection, ...lane.waiting.map(entry => entry.projection)]);
      }
      let state;
      let uncertainStop;
      try { state = await store.setMessageQueuePaused(sessionId, paused, generation, stop); }
      catch (error) {
        if (error.outcome !== "unknown" && !error.committed) throw error;
        // Reconcile a lost acknowledgement without repeating the write.
        pausedQueues.add(sessionId);
        state = await store.readMessageQueue(sessionId);
        // A pre-existing pause does not prove that this exact target was
        // validated. Reconcile the gate but never interrupt on a lost write.
        if (stop) uncertainStop = error;
      }
      if (state.paused) {
        pausedQueues.add(sessionId);
        for (const entry of lane?.waiting.splice(0) ?? [])
          registerRuntimeQueuedWork(sessionId, entry.task.operationId, entry.superAgentEnabled);
      } else {
        pausedQueues.delete(sessionId);
        for (const id of parked.get(sessionId) ?? []) registerRuntimeQueuedWork(sessionId, id);
        parked.delete(sessionId);
      }
      if (uncertainStop) throw uncertainStop;
      return state;
    } finally {
      switchRevision++;
      changingQueues.delete(sessionId);
      gate.resolve();
      if (lane && !lane.current && liveSessions.get(sessionId) === lane) {
        if (!lane.waiting.length) lane.waitingForPrior = false;
        if (!lane.waitingForPrior) advanceLive(lane, lane.tail);
      }
      scheduleAgentWorkDrain?.(sessionId);
    }
  }

  async function withLiveQueueRemoval(sessionId, operationId, remove) {
    const lane = liveSessions.get(sessionId);
    const entry = lane?.waiting.find(item => item.task.operationId === operationId);
    if (lane?.current?.task.operationId === operationId || entry?.removing)
      throw Object.assign(new Error("This message is no longer available."), {code:"SESSION_BUSY"});
    if (!entry) return remove();
    entry.removing = true;
    let release = false;
    try {
      await entry.projection;
      const result = await remove();
      release = true;
      return result;
    } catch (error) {
      release = error.outcome === "unknown" || error.committed;
      if (release) {
        // Never replay an uncertain cancellation. Only a proven queued row
        // may be handed back to the transactional dispatcher.
        if (await store.releaseLiveQueuedMessage(sessionId, operationId))
          registerRuntimeQueuedWork(sessionId, operationId, entry.superAgentEnabled);
      }
      throw error;
    } finally {
      entry.removing = false;
      const index = lane.waiting.indexOf(entry);
      if (release && index >= 0) lane.waiting.splice(index, 1);
      if (liveSessions.get(sessionId) === lane && !lane.current && !lane.waitingForPrior)
        advanceLive(lane, lane.tail);
    }
  }

  function releaseLiveReceiptWait(sessionId, operationId) {
    const lane = liveSessions.get(sessionId);
    if (lane?.current?.task.operationId === operationId && (!lane.current.turnId || lane.current.receiptTimedOut))
      advanceLive(lane, lane.current.finished.catch(() => {}));
  }

  async function closeLiveWrites() {
    const unsent = [];
    for (const lane of liveSessions.values()) {
      for (const entry of lane.waiting.splice(0)) {
        unsent.push(entry.projection.then(() => store.releaseLiveQueuedMessage(lane.sessionId, entry.task.operationId)));
      }
    }
    await Promise.all([Promise.all(unsent), flushLiveWrites()]);
  }

  async function flushLiveWrites() {
    const writes = [];
    for (const lane of liveSessions.values()) {
      writes.push(lane.tail);
      if (lane.current) writes.push(lane.current.finished);
      for (const entry of lane.waiting) writes.push(entry.projection);
    }
    await Promise.allSettled(writes);
  }

  async function admitActiveUserMessage(input, reference, assertBindingCurrent, superAgentEnabled, onScheduled, ordinaryDispatch, onDispatch) {
    const scheduled = write => {
      onScheduled?.();
      return write;
    };
    const session = reference.metadata.session;
    const sessionId = session.id;
    while (changingQueues.has(sessionId)) await changingQueues.get(sessionId);
    if ((pausedQueues.has(sessionId) || interruptPending(sessionId, reference.logicalSessionId))
        && isUserConversation({kind:"user", source:input.source}))
      return scheduled(store.admitUserMessage(input, { requireBoundRole: true }));
    let lane = liveSessions.get(sessionId);
    // Released live reservations are now owned by the transactional drain.
    // A fresh fast send cannot overtake them while the prior turn finishes.
    if (ordinaryDispatch && queuedBySession.has(sessionId) && !lane?.waitingForPrior)
      return scheduled(store.admitUserMessage(input, { requireBoundRole: true }));
    if (ordinaryDispatch && lane && lane.key !== routeKey(reference))
      throw Object.assign(new Error("Previous Session binding still has live work."), {code:"SESSION_BINDING_CHANGED", dispatchState:"not_sent"});
    if (ordinaryDispatch) {
      assertBindingCurrent();
      if (!lane) {
        const waitingForPrior = ordinaryDispatch.busy || draining.has(sessionId) || queuedBySession.has(sessionId)
          || watchedSessions.has(sessionId) || pendingSettlements.has(sessionId);
        lane = {sessionId, logicalSessionId:reference.logicalSessionId, holds:0,
          key:routeKey(reference), current:null, waiting:[], waitingForPrior, tail:Promise.resolve(),
          admissions:Promise.resolve(), projecting:new Map()};
        liveSessions.set(sessionId, lane);
        if (lane.logicalSessionId) logicalLanes.set(lane.logicalSessionId, lane);
        physicalRoutes.set(lane.key, lane);
      }
      const {clientReceipt, ...source} = input.source;
      const queued = Boolean(lane.current || lane.holds || lane.waitingForPrior || lane.waiting.length);
      const task = {kind:"user", sessionId, operationId:input.messageId, agentId:input.agentId,
        status:queued ? "queued" : "running", createdAt:input.createdAt, text:input.text, source};
      const entry = {input, reference, assertBindingCurrent, ordinaryDispatch, superAgentEnabled,
        task, queued, onDispatch, earlyEnds:new Map()};
      if (queued) {
        entry.projection = persistLiveAdmission(lane, {...input, source:{...input.source, liveDispatchReserved:true}}, {requireBoundRole:true});
        entry.projection.catch(error => logError("agent-work.persist-queued-admission", error, {sessionId,operationId:task.operationId}));
        lane.waiting.push(entry);
        if (lane.waitingForPrior) {
          watchedSessions.add(sessionId);
          scheduleAgentWorkDrain?.(sessionId, source.latencyTrace, task.operationId);
        }
      } else startLive(lane, entry);
      onScheduled?.();
      // Local acceptance is final once the live lane owns this request.
      // Provider acknowledgement and SQLite projection update it independently.
      return {inserted:true, memoryAccepted:true, task, projection:entry.projection};
    }
    if (lane || draining.has(sessionId) || queuedBySession.has(sessionId) ||
        watchedSessions.has(sessionId) || pendingSettlements.has(sessionId)) {
      return scheduled(store.admitUserMessage(input, { requireBoundRole: true }));
    }
    draining.add(sessionId);
    let dispatch;
    try {
      const task = { kind: "user", sessionId, operationId: input.messageId, agentId: input.agentId, source: input.source, text: input.text };
      const host = await hostDecision(task, { session });
      if (!host.allowed || changingQueues.has(sessionId) || pausedQueues.has(sessionId)
          || interruptPending(sessionId, reference.logicalSessionId))
        return await scheduled(store.admitUserMessage(input, { requireBoundRole: true }));
      const admitted = await scheduled(store.command("admitUserMessage",
        [input, { claimIdle: true, supportsNoTools: host.supportsNoTools === true }]));
      if (admitted.inserted && admitted.task.status === "running") {
        const { task, delivery, directUserIntentContext } = admitted;
        onDispatch?.(task.startedAt);
        dispatch = dispatchClaimed(task, null, { reference, delivery, directUserIntentContext, superAgentEnabled,
          assertBindingCurrent }).catch(error => logError("agent-work.active-dispatch", error, { sessionId, operationId: task.operationId }));
      }
      return admitted;
    } finally {
      if (dispatch) dispatch.finally(() => draining.delete(sessionId));
      else draining.delete(sessionId);
    }
  }
  async function drainAgentWork(sessionId) {
    if ((liveSessions.has(sessionId) && !liveSessions.get(sessionId).waitingForPrior) || draining.has(sessionId)) return;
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
    try {
      const settle = () => store.settleRuntimeQueueDispatch(claimed, outcome);
      result = await (store.conversationPersistence && outcome.state !== "not_dispatched"
        ? writeConversationFact(store, "settleRuntimeQueueDispatch", [claimed, outcome])
        : outcome.state === "unknown" ? persistProviderFact(settle) : settle());
    }
    catch (writeError) {
      if (writeError.outcome !== 'not_submitted') pendingSettlements.delete(sessionId);
      throw writeError;
    }
    pendingSettlements.delete(sessionId);
    if (result?.status === 'queued') {
      retries.set(claimed.operationId, retryCount);
      registerRuntimeQueuedWork(sessionId, claimed.operationId, pending.selectedMode);
    } else retries.delete(claimed.operationId);
    return result;
  }
  async function drain(sessionId) {
    const pending = pendingSettlements.get(sessionId);
    if (pending) { await settleFailure(sessionId, pending); return; }
    const observedSwitch = switchRevision;
    let state = await snapshot(sessionId);
    const held = () => interruptPending(sessionId, state.logical?.logicalSessionId);
    if (state.queuePaused && observedSwitch === switchRevision && !changingQueues.has(sessionId))
      pausedQueues.add(sessionId);
    if (state.queuePaused || pausedQueues.has(sessionId) || changingQueues.has(sessionId) || held()) {
      const active = queuedBySession.get(sessionId);
      state.queued = state.queued.filter(task => {
        if (!isUserConversation(task)) return true;
        // Never park from an old read that may have raced Resume.
        if (pausedQueues.has(sessionId) && active?.delete(task.operationId)) {
          if (!parked.has(sessionId)) parked.set(sessionId, new Set());
          parked.get(sessionId).add(task.operationId);
        }
        return false;
      });
      if (active && !active.size) queuedBySession.delete(sessionId);
    } else if (state.queueHead) {
      state.queued = state.queued.filter(task => !task.source?.deliveryId || !isUserConversation(task)
        || task.operationId === state.queueHead);
    }
    if (state.running) {
      const phase = dispatchPhase(state.running.source, state.running.targetTurnId, state.running.executionEvidence);
      if (phase === "uncertain" && !state.terminal && !state.receiptTurnId) {
        await wait(state, dispatchBlocked('PREVIOUS_MESSAGE_RECEIPT_PENDING', 'waiting', '上一条消息的投递结果未知，可在原消息上结束等待。'));
        return;
      }
      // An acknowledged external intent without a Turn is not an idle claim.
      // Reconcile its persisted evidence even if the Provider cannot be probed;
      // the Worker retains it as unknown and never authorizes a replay.
      const live = state.terminal || state.receiptTurnId || phase === "dispatching" ? 'idle' : await inspect(sessionId, state);
      if (!['idle', 'stopped'].includes(live)) { await wait(state, dispatchBlocked(live === 'running' ? 'SESSION_BUSY' : 'SESSION_STATE_UNAVAILABLE')); return; }
      const recovered = await store.recoverRuntimeQueueOperation(state.running, state.runIdentity);
      if (recovered?.status === 'queued') registerRuntimeQueuedWork(sessionId, recovered.operationId);
      return;
    }
    const lane = liveSessions.get(sessionId);
    if (lane?.waitingForPrior) {
      watchedSessions.add(sessionId);
      const reserved = new Set(lane.waiting.map(entry => entry.task.operationId));
      state.queued = state.queued.filter(task => !reserved.has(task.operationId));
      if (!state.queued.length) {
        if (state.priorUnsettled || held()) return;
        if (sessionHasActiveRun(state.session) && !["idle", "stopped"].includes(await inspect(sessionId, state))) {
          watchedSessions.add(sessionId);
          return;
        }
        if (held()) return;
        lane.waitingForPrior = false;
        advanceLive(lane, lane.tail);
        return;
      }
    }
    if (!state.boundAgent) { await wait(state, dispatchBlocked('SESSION_ROLE_UNBOUND', 'blocked')); return; }
    let next = null, claimed = null, host;
    for (const candidate of state.queued) {
      host = await hostDecision(candidate, state);
      if (isUserConversation(candidate) && (changingQueues.has(sessionId) || pausedQueues.has(sessionId) || held())) continue;
      if (host.allowed && candidate.kind === "user" && state.logical?.activeBinding?.state === "active"
          && !state.logical.archived && !state.session.archived && hasDispatchContext
          && !hasDispatchContext({ sessionId, bindingId: state.logical.activeBinding.bindingId, routingVersion: state.logical.routingVersion })) {
        waitingForContext.add(sessionId);
        return;
      }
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
        const waitMs = await channelMailbox.waitMs(next.deliveryId, next.operationId);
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
      if (isUserConversation(next) && (changingQueues.has(sessionId) || pausedQueues.has(sessionId) || held())) return;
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
      if (isUserConversation(claimed) && (changingQueues.has(sessionId) || pausedQueues.has(sessionId) || held()))
        host = dispatchBlocked("MESSAGE_QUEUE_PAUSED", "paused");
      const prepared = await store.prepareRuntimeQueueDispatch(claimed, { observedRun: state.runIdentity,
        reconciledIdle: idle, hostDecision: host, supportsNoTools: host.supportsNoTools === true });
      if (!prepared?.prepared) {
        if (prepared?.task?.status === 'failed') {
          forgetRuntimeQueuedWork(sessionId, claimed.operationId);
          return 'retired';
        }
        if (prepared?.task?.status === 'queued') registerRuntimeQueuedWork(sessionId, prepared.task.operationId);
        return;
      }
      claimed = prepared.task;
    }
    return dispatchClaimed(claimed, routed.route);
  }
  async function dispatchClaimed(claimed, deliveryRoute = null, activeAdmission = null) {
    const sessionId = claimed.sessionId;
    const latencyTrace = normalizeSessionMessageLatencyTrace(claimed.source?.latencyTrace ?? {}, { sessionId, traceId: claimed.source?.syncClientMessageId });
    if (!activeAdmission) watchedSessions.add(sessionId);
    const selectedMode = activeAdmission?.superAgentEnabled ?? selectedModes.get(claimed.operationId);
    waitingForContext.delete(sessionId);
    forgetRuntimeQueuedWork(sessionId, claimed.operationId);
    logSessionMessageLatency(latencyTrace, 'task_claimed');
    let submitted = false;
    try {
      if (activeAdmission) {
        const host = await hostDecision(claimed, {session:activeAdmission.reference.metadata.session});
        if (!host.allowed) throw Object.assign(new Error(host.message ?? host.code), {
          code:host.code, dispatchState:"not_sent", decision:host
        });
      }
      let turnId = null;
      if (claimed.kind === 'collaboration') {
        const delivered = await dispatchSessionChannelDelivery(claimed.deliveryId, deliveryRoute);
        if (delivered?.status !== 'delivered') {
          const knownWaiting = ['pending', 'queued'].includes(delivered?.status);
          const result = await store.settleRuntimeQueueDispatch(claimed, {
            state: knownWaiting ? 'not_dispatched' : delivered?.status === 'failed' ? 'failed' : 'unknown',
            code: 'CHANNEL_DELIVERY_WAIT', message: delivered?.lastError ?? '通道投递结果等待确认。' });
          if (result?.status === 'queued') registerRuntimeQueuedWork(sessionId, result.operationId);
          return;
        }
        turnId = delivered.targetTurnId;
      } else {
        const response = await sendUnifiedSessionMessage(claimed.sessionId, claimed.source?.messageContent ?? claimed.text,
          claimed.source, { fromAgentWorkQueue: true, agentTask: claimed, selectedMode, latencyTrace, ...(activeAdmission && { activeAdmission }) });
        turnId = response.result?.turnId ?? response.result?.turn?.id ?? null;
      }
      submitted = true;
      if (activeAdmission?.projection) claimed = (await activeAdmission.projection).task;
      if (activeAdmission || claimed.kind === "collaboration")
        await writeConversationFact(store, "settleRuntimeQueueDispatch", [claimed, { state: 'started', turnId }]);
      else await persistProviderFact(() => store.settleRuntimeQueueDispatch(claimed, { state: 'started', turnId }));
      retries.delete(claimed.operationId);
    } catch (error) {
      if (!submitted && error.code === "PROVIDER_DISPATCH_TIMEOUT" && error.dispatchAttempted && error.dispatchState === "unknown") {
        // Keep receipt reconciliation off the live acceptance path.
        activeAdmission?.submitted?.resolve({ receiptPending: true, turnId: error.providerTurnId });
        if (activeAdmission?.projection) claimed = (await activeAdmission.projection).task;
        const outcome = { state: "unknown", code: error.code, deliveryId: error.deliveryId,
          bindingId: error.bindingId, routingVersion: error.routingVersion, providerTurnId: error.providerTurnId ?? null,
          message: "正在等待 Provider 确认送达，消息不会自动重发。" };
        const pending = { claimed, outcome };
        pendingSettlements.set(sessionId, pending);
        await settleFailure(sessionId, pending);
        return;
      }
      const waiting = !submitted && userMessageWaitDecision(claimed, error);
      if (!waiting) activeAdmission?.submitted?.reject(error);
      if (activeAdmission?.projection) claimed = (await activeAdmission.projection).task;
      if (waiting) {
        const outcome = { state: 'not_dispatched', kind: waiting.kind, code: waiting.code, message: waiting.message,
          unsentDeliveryId: error.unsentDeliveryId ?? activeAdmission?.delivery.deliveryId };
        const pending = { claimed, outcome, selectedMode, retryCount: retries.get(claimed.operationId) ?? 0 };
        pendingSettlements.set(sessionId, pending);
        const task = await settleFailure(sessionId, pending);
        if (task?.status !== 'queued') throw error;
        activeAdmission?.submitted?.resolve({queued:true, task});
        if (hasDispatchContext && waiting.code === "SESSION_BUSY") waitingForContext.add(sessionId);
        return;
      }
      logError('agent-work.dispatch', error, { sessionId, operationId: claimed.operationId, stage: error.stage ?? 'dispatch', messageId: claimed.source?.messageId ?? claimed.operationId });
      if (submitted || error.dispatchState !== 'not_sent' && (error.committed === true || error.outcome === 'unknown'
          || error.stage === "message_dispatch_receipt" && error.providerTurnId)) {
        // The intent is already durable. Never issue a compensating failure or
        // replay after a lost write acknowledgment.
        retries.delete(claimed.operationId); throw error;
      }
      const retry = agentWorkPreDeliveryRetryDecision({
        errorCode: error.stage === "channel_preparation" ? error.cause?.code : error.code, targetTurnId: claimed.targetTurnId,
        previousRetryCount: retries.get(claimed.operationId) ?? 0, maxRetries: 3 });
      const knownUnsent = ['not_dispatched', 'not_sent'].includes(error.dispatchState)
        || !error.dispatchState && !error.dispatchAttempted && ['SESSION_BUSY', 'WORKSPACE_INSPECTION_TRANSIENT'].includes(error.code);
      const pause = error.code === 'PROVIDER_DISABLED' && knownUnsent;
      const source = claimed.source;
      const waitForIdle = error.code === 'SESSION_BUSY' && error.dispatchState === 'not_sent' && !claimed.targetTurnId
        && source?.type === 'mailbox_event' && (source.checklistContinuation || source.coordinationContinuation
          || ['shadow_report', 'shadow_delivery_blocked'].includes(source.coordinationPurpose));
      const shouldRetry = !isInteractiveClientMessage(claimed) && !error.dispatchAttempted && knownUnsent && (pause || waitForIdle || retry.shouldRetry);
      const message = error.stage === 'context_assembly' ? '准备消息上下文失败：' + error.message : error.message;
      const outcome = { state: shouldRetry ? 'not_dispatched' : knownUnsent ? 'failed' : 'unknown',
        code: error.code, message, kind: pause ? 'paused' : 'waiting', unsentDeliveryId: error.unsentDeliveryId ?? (knownUnsent && activeAdmission ? activeAdmission.delivery.deliveryId : undefined) };
      const pending = { claimed, outcome, retryCount: retry.retryCount };
      pendingSettlements.set(sessionId, pending);
      try {
        await settleFailure(sessionId, pending);
      } catch (writeError) {
        logError('agent-work.dispatch.settlement', writeError, { sessionId, operationId: claimed.operationId, stage: 'settlement' });
        throw error;
      }
      if (!shouldRetry) throw error;
    }
  }
  let discoveryFlight = null;
  async function discover() {
    await sessionMailbox?.syncQueuedOperations(registerRuntimeQueuedWork);
    await syncSessionChannelDeliveriesIntoAgentWorkQueue();
  }
  async function tickAgentWorkQueue({ forceDiscovery = true } = {}) {
    const sessions = () => [...new Set([...queuedBySession.keys(), ...watchedSessions])];
    const drains = Promise.all(sessions().map(drainAgentWork));
    if (!discoveryFlight && forceDiscovery) {
      const flight = discover(); discoveryFlight = flight;
      flight.finally(() => { if (discoveryFlight === flight) discoveryFlight = null; }).catch(() => {});
    }
    await Promise.all([drains, discoveryFlight]);
    await Promise.all(sessions().map(drainAgentWork));
  }
  return { contextPublished, holdLiveInterrupt, pauseForUserInterrupt, setMessageQueuePaused, admitActiveUserMessage, receiveLiveProviderEvent, withLiveQueueRemoval, releaseLiveReceiptWait, closeLiveWrites, flushLiveWrites, registerRuntimeQueuedWork, forgetRuntimeQueuedWork, moveRuntimeQueuedWork,
    runtimeQueuePosition, liveAdmissionForEvent,
    drainAgentWork: maintenance ? maintenance.guard(drainAgentWork, { skip: true }) : drainAgentWork,
    tickAgentWorkQueue: maintenance ? maintenance.guard(tickAgentWorkQueue, { skip: true }) : tickAgentWorkQueue };
}
