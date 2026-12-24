// Terminal database settlement is part of Provider ingestion. This host owns
// only runtime cleanup and the durable, claimed follow-up effect.
export function createProviderTerminalLifecycle({
  store, continuePendingWorkspaceTransition, continuePendingProviderSwitch,
  scheduleAgentWorkDrain, onTurnSettled = () => {}, settleNativeTurn, checklistSettled = () => {},
  flushMemoryTopics = () => {}, logger = console
}) {
  let inflight = null, closed = false, timer = null;
  const report = error => { try { logger.warn("[provider-terminal] follow-up deferred", error?.code ?? "TERMINAL_FOLLOWUP_FAILED"); } catch {} };

  async function processEffect(effect) {
    // A lost claim response never authorizes a Provider/Git action. A claimed
    // effect abandoned by a process restart is recorded as unknown, not replayed.
    const context = await store.claimProviderTerminalEffect(effect.effectId);
    if (!context) return;
    const { event, session, logicalRoute, claimId, effectId } = context;
    try {
      await onTurnSettled({ event, logicalRoute, session });
      if (session?.superAgentRole === "request" && logicalRoute?.logicalSessionId && event.turnId && event.bindingId) {
        await settleNativeTurn(logicalRoute.logicalSessionId, {
          sessionId: session.id, bindingId: event.bindingId, turnId: event.turnId
        });
      }
      if (session) await flushMemoryTopics(session.id);
      if (context.mayContinue && event.payload?.suppressAutomaticContinuation !== true) {
        await checklistSettled({ event, session, logicalRoute });
        const switched = await continuePendingProviderSwitch(logicalRoute);
        requireSettledTransition(switched);
        if (!switched && context.terminalStatus === "completed") {
          requireSettledTransition(await continuePendingWorkspaceTransition(logicalRoute, event.turnId));
        }
        await scheduleAgentWorkDrain(context.sessionId);
      }
      await store.settleProviderTerminalEffect(effectId, { claimId, outcome: "completed" });
    } catch (error) {
      // It may have crossed an external boundary. Never retry that boundary
      // just because its acknowledgement or later cleanup failed.
      try { await store.settleProviderTerminalEffect(effectId, { claimId, outcome: "unknown", errorCode: error?.code ?? "TERMINAL_FOLLOWUP_FAILED" }); }
      catch (receiptError) { report(receiptError); }
      report(error);
    }
  }

  function drain() {
    if (!timer || closed) return Promise.resolve();
    if (inflight) return inflight;
    inflight = (async () => {
      const rows = await store.readPendingProviderTerminalEffects({ limit: 50 });
      for (const effect of rows) {
        if (!timer || closed) break;
        try { await processEffect(effect); } catch (error) { report(error); }
      }
    })().finally(() => { inflight = null; });
    return inflight;
  }

  function handleCommittedProviderTerminalLifecycle({ event }) {
    if (!["turn.completed", "turn.failed", "turn.cancelled"].includes(event?.type)) return;
    // Receiver order ends at the committed database receipt. External
    // transitions cannot hold up subsequent Provider event ingestion.
    void drain().catch(report);
  }
  handleCommittedProviderTerminalLifecycle.drain = drain;
  // Recovery runs while both consumers are stopped. Never sweep a fresh claim.
  handleCommittedProviderTerminalLifecycle.recover = async () => {
    if (timer || closed) return;
    let page;
    do { page = await store.recoverProviderTerminalEffects({ limit: 100 }); }
    while (!closed && page.recovered === 100);
  };
  handleCommittedProviderTerminalLifecycle.start = () => {
    if (closed || timer) return;
    timer = setInterval(() => { void drain().catch(report); }, 2000);
    timer.unref?.();
    void drain().catch(report);
  };
  handleCommittedProviderTerminalLifecycle.pause = async () => {
    clearInterval(timer);
    timer = null;
    await inflight;
  };
  handleCommittedProviderTerminalLifecycle.close = () => {
    closed = true;
    return handleCommittedProviderTerminalLifecycle.pause();
  };
  return handleCommittedProviderTerminalLifecycle;
}

function requireSettledTransition(result) {
  if (["failed", "outcome_unknown"].includes(result?.status)) {
    throw Object.assign(new Error("The workspace transition did not confirm completion; queued work remains paused."), {
      code: result.errorCode ?? "TERMINAL_TRANSITION_UNCONFIRMED"
    });
  }
}
