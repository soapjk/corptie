import { approvalRequestIsCurrent } from "./clientSessionAPI.mjs";

// Session interaction command boundary; pending input dispatches belong to this
// instance, while durable item status stays in the shared timeline authority.
export function createSessionInteractionCommands({
  store, requireSessionReference, sessionApplicationService, providerEventIngestion,
  handleCommittedProviderTerminalLifecycle, sendUnifiedSessionMessage, emitEvent, now,
  holdLiveInterrupt = () => null, pauseForUserInterrupt,
  liveInterruptTarget = () => null, interruptTimeoutMs = 15_000, onInterruptRequested = () => {}, mcpInteractions = null, childTaskDiscard = () => null, coordinationDecisions = () => null
}) {
  const interrupts = new Map();
  async function interruptUnifiedSession(sessionId, source = { type: "desktop" }, options = {}) {
    const reason = options.reason ?? "user_interrupt";
    const userStop = reason === "user_interrupt";
    const reservation = userStop && (options.liveHold ?? holdLiveInterrupt(sessionId, options.expectedTurnId, options.expectedBindingId));
    const hold = reservation && await reservation;
    try {
      let target = hold?.target ?? liveInterruptTarget(sessionId, options.expectedBindingId, options.expectedTurnId);
      const lookup = target ? "live" : "store";
      const started = performance.now();
      target ??= await store.readSessionInterruptTarget(sessionId, { includeRunningWork: userStop || reason === "parent_user_interrupt" });
      if (!target || (userStop && !target.turnId))
        throw Object.assign(new Error("Session has no active Provider turn."), { code: "NO_ACTIVE_RUN", statusCode: 409 });
      if ((options.expectedBindingId && options.expectedBindingId !== target.bindingId)
        || (options.expectedTurnId && options.expectedTurnId !== target.turnId)
        || (hold && sessionId !== target.sessionId && sessionId !== target.logicalSessionId)) {
        throw Object.assign(new Error("The target execution changed before interruption."), { code: "SESSION_INTERRUPT_TARGET_CHANGED", statusCode: 409 });
      }
      const key = JSON.stringify([target.sessionId, target.bindingId, target.turnId, reason]);
      let pending = interrupts.get(key);
      if (!pending) {
        pending = dispatchStop(target, source, options, lookup, started, userStop, hold).finally(() => interrupts.delete(key));
        interrupts.set(key, pending);
      }
      const result = await pending;
      if (options.returnQueueState) return result;
      return options.ackOnly ? result.session : result.session ?? await store.getSession(target.sessionId);
    } finally {
      if (hold && hold !== options.liveHold) hold.release();
    }
  }

  async function dispatchStop(target, source, options, lookup, started, userStop, hold) {
    // This write is the prerequisite for a user interrupt. Runtime cleanup
    // remains independent and cannot release the queue on timeout or error.
    let messageQueue;
    if (userStop) {
      try {
        messageQueue = await pauseForUserInterrupt(target, Boolean(hold));
        if (!messageQueue?.paused) throw new Error("Queue pause was not acknowledged");
      } catch (error) {
        if (error.code === "SESSION_INTERRUPT_TARGET_CHANGED") throw error;
        throw Object.assign(new Error("Queue pause unconfirmed. Stop was not sent.", { cause: error }),
          { code: "QUEUE_PAUSE_UNCONFIRMED", statusCode: 503 });
      }
    }
    try {
      if (hold && await hold.finished()) return { session: null, messageQueue, alreadyEnded: true };
      return { session: await stopTarget(target, source, options, lookup, started, userStop), messageQueue };
    } catch (error) {
      if (messageQueue) error.messageQueue = messageQueue;
      throw error;
    }
  }

  async function stopTarget(reference, source, options, lookup, started, userStop) {
    const activeTurnId = reference.turnId;
    let session;
    const cleanup = Promise.resolve().then(() => onInterruptRequested({
      ...reference, source, reason: options.reason ?? "user_interrupt"
    })).catch(error => console.warn("[session-interrupt] runtime cleanup failed", error?.code ?? error?.message));
    let timeout;
    console.info(`[session-interrupt] requested session=${reference.sessionId} binding=${reference.bindingId} turn=${activeTurnId}`);
    try {
      session = await Promise.race([
        sessionApplicationService.interrupt(reference.sessionId, { source, expectedExecution: reference, interruptTarget: reference, userStop,
          ...(options.reason === "child_instruction_replaced" && { stopTurnCommands: true }) }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(Object.assign(
            new Error("Stop acknowledgement timed out; Provider execution state is unknown. No cancellation has been confirmed."),
            { code: "SESSION_INTERRUPT_TIMEOUT", statusCode: 504 }
          )), interruptTimeoutMs);
        })
      ]);
    } catch (error) {
      console.warn(`[session-interrupt] result session=${reference.sessionId} turn=${activeTurnId} code=${error?.code ?? "UNKNOWN"}`);
      // A Provider that reports "no active turn" has no execution left to stop,
      // so the persisted run must be reconciled locally. The reported turn id is
      // deliberately not required to match: an Adapter rebuilt after a restart
      // has no in-memory turn id at all, and a mismatched id still means the
      // Provider itself is idle. Only the Provider Session identity must match.
      const inactive = error?.code === "PROVIDER_TURN_NOT_ACTIVE"
        && error.providerSessionId === reference.providerSessionId;
      const providerSessionUnavailable = error?.code === "PROVIDER_SESSION_UNAVAILABLE";
      if ((!inactive && !providerSessionUnavailable) || !activeTurnId) throw error;
      if (inactive && error.turnId && error.turnId !== activeTurnId) {
        console.warn(`[session-interrupt] provider idle turn=${error.turnId} persisted=${activeTurnId}`);
      }
      session = await settleUnavailableProviderSessionInterrupt(reference, activeTurnId, source, inactive, userStop);
    } finally {
      clearTimeout(timeout);
    }
    console.info(`[session-interrupt] acknowledged session=${reference.sessionId} turn=${activeTurnId} lookup=${lookup} elapsedMs=${Math.round(performance.now() - started)}`);
    if (options.reason === "parent_user_interrupt") await cleanup;
    emitEvent("SessionRunInterrupted", {
      sessionId: reference.sessionId,
      logicalSessionId: reference.logicalSessionId,
      turnId: activeTurnId, bindingId: reference.bindingId, session,
      source
    }, { sessionId: reference.sessionId, source });
    return session;
  }

  async function settleUnavailableProviderSessionInterrupt(reference, activeTurnId, source, inactive, userStop) {
    const timestamp = now();
    const ingestion = await providerEventIngestion.ingestObservation({ ...reference, turnId: activeTurnId }, {
      schemaVersion: 1,
      providerId: reference.providerId,
      providerSessionId: reference.providerSessionId,
      bindingId: reference.bindingId,
      logicalSessionId: reference.logicalSessionId,
      routingVersion: reference.routingVersion,
      providerEventId: `corptie:interrupt-unavailable:${activeTurnId}`,
      providerSequence: null,
      turnId: activeTurnId,
      type: "turn.cancelled",
      occurredAt: timestamp,
      receivedAt: timestamp,
      payload: {
        nativeType: "corptie.interrupt.provider_session_unavailable",
        status: "cancelled",
        suppressAutomaticContinuation: userStop,
        error: {
          code: inactive ? "PROVIDER_TURN_NOT_ACTIVE" : "PROVIDER_SESSION_UNAVAILABLE",
          message: inactive
            ? "The Provider confirmed no active turn; Corptie reconciled this persisted run after the user's stop request. Original completion outcome is unknown."
            : "The Provider Session no longer exists; Corptie settled its persisted run as interrupted."
        },
        source
      },
      rawPayload: { source }
    });
    if (ingestion.status === "applied") {
      await handleCommittedProviderTerminalLifecycle({
        event: ingestion.event, projection: ingestion.projection, logicalRoute: ingestion.logicalRoute
      });
      console.warn(`[session-interrupt] settled unavailable Provider Session locally session=${reference.sessionId} turn=${activeTurnId}`);
      return ingestion.projection?.session ?? await store.getSession(reference.sessionId);
    }
    if (ingestion.status === "duplicate") return store.getSession(reference.sessionId);
    console.warn(`[session-interrupt] local settle not applied session=${reference.sessionId} turn=${activeTurnId} status=${ingestion.status} code=${ingestion.code ?? "none"}`);
    const error = new Error("The unavailable Provider Session could not be settled locally.");
    error.code = ingestion.code ?? "SESSION_INTERRUPT_RECONCILIATION_FAILED";
    throw error;
  }

  async function respondUnifiedSessionApproval(sessionId, input = {}, source = { type: "desktop" }) {
    const reference = await requireSessionReference(sessionId);
    const summary = reference.metadata.session;
    const discard = childTaskDiscard();
    const hostItemId = input.itemId ?? input.choiceId;
    if (discard?.owns(hostItemId)) return discard.respond(reference, { ...input, itemId: hostItemId }, source);
    if (typeof input.itemId === "string" && input.itemId) {
      const item = await store.getSessionItem(reference.sessionId, input.itemId);
      if (!approvalRequestIsCurrent(item, reference.bindingId, input, source)) {
        const error = new Error("Approval request is no longer current.");
        error.code = "APPROVAL_NOT_PENDING";
        throw error;
      }
    }

    const approved = input.approved === true;
    const session = await sessionApplicationService.respondToApproval(sessionId, input, { summary, source, expectedReference: reference });

    emitEvent("SessionApprovalResponded", {
      sessionId: reference.sessionId,
      logicalSessionId: reference.logicalSessionId,
      approved,
      session,
      source
    }, { sessionId: reference.sessionId, source });
    return session;
  }

  const userInputDispatches = new Set();
  async function respondUnifiedSessionUserInput(sessionId, input = {}, source = { type: "desktop" }) {
    const reference = await requireSessionReference(sessionId);
    const key = `${reference.sessionId}:${input.itemId}`;
    if (userInputDispatches.has(key)) throw Object.assign(new Error("回答正在提交。"), { code: "USER_INPUT_IN_PROGRESS" });
    userInputDispatches.add(key);
    let claimed;
    try {
      claimed = await store.claimSessionUserInput({ sessionId: reference.sessionId, bindingId: reference.bindingId,
        input, expectedStatus: source?.type === "remote-client" ? "dispatching" : "pending" });
    } catch (error) { userInputDispatches.delete(key); throw error; }
    const { item, cancelling, claimId } = claimed;
    try {
      let result;
      if(item.userInput?.kind==='coordination_decision'){
        result=await coordinationDecisions().answer(reference.sessionId,item.id,input.answers,source);
      } else if (mcpInteractions?.owns(input.itemId)) {
        result = await mcpInteractions.respond(reference, input);
      } else if (String(input.itemId).startsWith("mcp-input:")) {
        throw Object.assign(new Error("MCP approval expired or the runtime was restarted."), { code: "USER_INPUT_NOT_PENDING" });
      } else if (item.userInput?.responseMode === "message") {
        if (!cancelling) {
          const text = [`回答消息 ${item.id} 中的问题：`, ...item.userInput.questions.map(q => `${q.question}\n${input.answers[q.id].join("；")}`)].join("\n\n");
          // Async questions do not suspend the Provider. Stop the obsolete
          // branch before admitting the answer to the ordinary work queue.
          // Never claim a submitted answer when stopping was not confirmed.
          const session = await store.getSession(reference.sessionId);
          if (session?.external?.activeTurnId || session?.rawStatus?.activeTurnId
            || session?.turnState === "running" || session?.status === "running") {
            await interruptUnifiedSession(sessionId, source, { reason: "user_input_answer" });
          }
          await sendUnifiedSessionMessage(sessionId, text, { ...source, userInputItemId: item.id, userInputTurnId: item.turnId });
        }
        result = await store.getSession(reference.sessionId);
      } else {
        result = await sessionApplicationService.respondToUserInput(sessionId, input, { summary: reference.metadata.session, source, expectedReference: reference });
      }
      await store.settleSessionUserInput({ sessionId: reference.sessionId, bindingId: reference.bindingId,
        itemId: item.id, claimId, status: cancelling ? "cancelled" : "submitted", answers: input.answers ?? null });
      emitEvent("SessionUserInputResponded", { sessionId: reference.sessionId, itemId: item.id,
        status: cancelling ? "cancelled" : "submitted" }, { sessionId: reference.sessionId, source });
      return result;
    } catch (error) {
      // A lost database receipt may already contain the submitted answer.
      // Never compensate an unknown write with another state transition.
      if (error?.outcome !== "unknown" && error?.committed !== true) {
        try { await store.settleSessionUserInput({ sessionId: reference.sessionId, bindingId: reference.bindingId,
          itemId: item.id, claimId,
          status: error?.code === "INVALID_USER_INPUT_ANSWER" ? "pending" : error?.code === "USER_INPUT_NOT_PENDING" ? "expired" : "awaiting_confirmation" }); }
        catch { /* Preserve the Provider failure; the durable claim prevents replay. */ }
      }
      throw error;
    } finally { userInputDispatches.delete(key); }
  }

  return { interruptUnifiedSession, respondUnifiedSessionApproval, respondUnifiedSessionUserInput };
}
