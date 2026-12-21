import { withCodexSessionPermissions } from "../utils/codexPermissions.mjs";

// Native command acknowledgements never infer turn progress; durable Provider
// events remain responsible for execution status.
export function createCodexSessionCommands({
  store, codexRuntime, now, codexAppServerSessionCapabilities, upsertManagedCodexSession,
  collaborationThreadOptionsForSession, invalidateWorkspaceRoute
}) {
  async function interruptCodexProviderSession(reference, context = {}) {
    const summary = context.summary ?? reference.metadata?.session;
    const activeTurnId = context.expectedExecution?.turnId ?? summary?.external?.activeTurnId ?? summary?.rawStatus?.activeTurnId ?? null;
    if (!activeTurnId) {
      const error = new Error("Session does not have an active turn to interrupt.");
      error.code = "NO_ACTIVE_RUN";
      throw error;
    }
    const stop = () => codexRuntime.interruptTurn(reference.providerSessionId, activeTurnId,
      ...(context.stopTurnCommands ? [{ stopTurnCommands: true }] : []));
    try {
      await stop();
    } catch (error) {
      // A user can stop a persisted turn before the selected session has
      // reattached. Check its original route and restore only that attachment.
      if (!context.userStop || error.code !== "PROVIDER_SESSION_NOT_ATTACHED") throw error;
      await probeCodexProviderBinding(reference);
      await stop();
    }
    // Command acknowledgement is not an execution-state event. The persisted
    // turn.cancelled Provider event owns the terminal Session projection.
    return context.interruptTarget ? null : await store.getSession(reference.sessionId) ?? summary;
  }

  async function updateCodexProviderConfiguration(reference, updates) {
    const sessionId = reference.sessionId;
    const threadId = reference.providerSessionId;
    const previous = await store.getSession(sessionId);
    if (updates.currentServiceTier !== undefined) {
      const current = previous?.external;
      const expectedModel = reference.metadata?.session?.external?.currentModel;
      if (current?.provider !== "codex-app-server" || (current.sessionId ?? current.threadId) !== threadId
          || (expectedModel && current.currentModel !== expectedModel)) {
        throw Object.assign(new Error("Session or model changed while applying the service tier."), {
          code: "SESSION_BINDING_CHANGED", statusCode: 409
        });
      }
    }
    const timestamp = now();
    const session = previous ?? {
      id: sessionId,
      title: `Codex ${threadId.slice(0, 8)}`,
      agent: "Codex",
      status: "complete",
      progress: 1,
      summary: "Corptie-managed Codex task",
      capabilities: codexAppServerSessionCapabilities({ canInterrupt: false }),
      updatedAt: timestamp,
      accent: "cyan",
      external: { provider: "codex-app-server", threadId, source: "corptie" }
    };
    const nextSession = {
      ...session,
      updatedAt: timestamp,
      capabilities: {
        ...(session.capabilities ?? {}),
        canSwitchModel: true,
        canSwitchReasoning: true
      },
      external: {
        ...session.external,
        provider: "codex-app-server",
        threadId,
        ...updates
      }
    };
    await upsertManagedCodexSession(nextSession);
    return nextSession;
  }

  async function updateCodexProviderPermissions(reference, permissions) {
    const previous = reference.metadata?.session
      ?? await store.getSession(reference.sessionId);
    if (!previous) {
      const error = new Error("Session not found.");
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    const session = withCodexSessionPermissions({
      ...previous,
      updatedAt: now()
    }, permissions);
    await upsertManagedCodexSession(session);
    return session;
  }

  async function respondCodexProviderApproval(reference, input = {}, context = {}) {
    const summary = context.summary ?? reference.metadata?.session;
    const approved = input.approved === true;
    await codexRuntime.respondToApproval(reference.providerSessionId, {
      approved,
      optionId: input.optionId,
      itemId: input.itemId ?? input.choiceId
    });
    await store.clearActiveChoicePrompt(reference.sessionId);
    // Do not guess that the Provider resumed. approval.resolved and subsequent
    // turn events own execution state; the command response is transport-only.
    return await store.getSession(reference.sessionId) ?? summary;
  }

  async function respondCodexProviderUserInput(reference, input = {}, context = {}) {
    const summary = context.summary ?? reference.metadata?.session;
    await codexRuntime.respondToUserInput(reference.providerSessionId, {
      itemId: input.itemId,
      action: input.action,
      answers: input.answers
    });
    // The transport acknowledgement is not evidence that the Provider resumed.
    return await store.getSession(reference.sessionId) ?? summary;
  }

  async function resumeCodexProviderSession(reference, context = {}) {
    const previous = reference.metadata?.session
      ?? await store.getSession(reference.sessionId);
    if (!previous) throw new Error("Session not found.");
    const attachment = context.toolHost?.providerAttachment ?? await collaborationThreadOptionsForSession(reference.sessionId);
    // Tool attachment does not own execution configuration. Finalization must
    // retain the workspace identity established by thread/start.
    const logical = reference.logicalSessionId
      ? await store.getLogicalSession?.(reference.logicalSessionId)
      : await store.getLogicalSessionByLegacySessionId?.(reference.sessionId);
    const cwd = logical?.activeBinding?.boundCwd ?? previous.external?.cwd;
    const runtimeOptions = {
      ...attachment,
      refreshMcp: context.toolHost?.materialization?.status === "applying",
      ...(cwd ? { cwd, runtimeWorkspaceRoots: previous.external?.runtimeWorkspaceRoots ?? [cwd] } : {})
    };
    if (runtimeOptions.refreshMcp && !context.retryToolRefresh && !context.forceProviderResume
      && context.purpose !== "session-unarchive" && codexRuntime.hasFreshStartupGateway?.(
        reference.providerSessionId, cwd, runtimeOptions.runtimeWorkspaceRoots, reference.sessionId, reference.bindingId
      )) return previous;
    if (context.purpose === "session-unarchive") {
      await codexRuntime.unarchiveThread(reference.providerSessionId);
    }
    await codexRuntime.ensureThreadResumed(reference.providerSessionId, runtimeOptions);
    // Resume is a transport command. It must not project a Provider snapshot
    // back into Corptie's product Session or repair list state as a side effect.
    return previous;
  }

  async function probeCodexProviderBinding(reference, context = {}) {
    const logical = reference.logicalSessionId
      ? await store.getLogicalSession(reference.logicalSessionId)
      : await store.getLogicalSessionByLegacySessionId(reference.sessionId);
    const binding = logical?.activeBinding ?? null;
    if (!binding || binding.bindingId !== reference.bindingId
        || binding.providerSessionId !== reference.providerSessionId
        || (reference.routingVersion != null && binding.routingVersion !== reference.routingVersion)) {
      const error = new Error("The Provider binding changed before its readiness probe.");
      error.code = "SESSION_BINDING_CHANGED";
      throw error;
    }
    const cwd = binding.boundCwd
      ?? reference.metadata?.session?.external?.cwd
      ?? null;
    const startedAt = Date.now();
    // This proves existence only. Full Tool/configuration matching remains
    // owned by dispatch; do not overwrite its proof with a cwd-only resume.
    const runtimeOptions = {
      cwd: cwd ?? undefined,
      runtimeWorkspaceRoots: cwd ? [cwd] : undefined,
      bindingReadinessProbe: true
    };
    if (context.reconcileOnly === true) {
      return codexRuntime.inspectThreadResume(reference.providerSessionId, runtimeOptions);
    }
    const result = await codexRuntime.ensureThreadResumed(reference.providerSessionId, runtimeOptions);
    return {
      ready: true,
      sessionId: reference.logicalSessionId ?? reference.sessionId,
      providerSessionId: reference.providerSessionId,
      threadAlreadyLoaded: result?.alreadyLoaded === true,
      durationMs: Date.now() - startedAt,
      runtimeEpoch: codexRuntime.readinessRuntimeEpoch?.(reference.providerSessionId)
    };
  }

  async function deleteCodexProviderSession(reference) {
    try {
      await codexRuntime.deleteThread(reference.providerSessionId);
    } catch (error) {
      // ACP wraps this specific native dependency as a generic internal error.
      if (error?.data?.details?.includes?.("forked history still references it")) {
        throw Object.assign(new Error("其他分叉会话仍在引用这段 Codex 历史，暂时无法删除。", { cause: error }),
          { code: "SESSION_FORK_DEPENDENCY", statusCode: 409 });
      }
      throw error;
    }
    invalidateWorkspaceRoute(reference.logicalSessionId);
    // Product Session deletion belongs to SessionApplicationService's common
    // removeSessionBinding hook. Keeping it out of the concrete Adapter is also
    // essential for recovery rollback, whose unbound replacement reference uses
    // the stable legacy Session id and must never delete that Corptie projection.
    return true;
  }

  async function renameCodexProviderSession(reference, title) {
    const previous = reference.metadata?.session
      ?? await store.getSession(reference.sessionId);
    if (!previous) throw new Error("Session not found.");
    await codexRuntime.setThreadName(reference.providerSessionId, title);
    const session = { ...previous, title, updatedAt: new Date().toISOString() };
    await upsertManagedCodexSession(session);
    return session;
  }

  async function readCodexProviderAccountUsage(reference = null) {
    const usage = await codexRuntime.readAccountRateLimits(reference?.providerSessionId);
    return {
      available: true,
      provider: "codex",
      model: reference?.metadata?.session?.external?.currentModel ?? null,
      ...usage
    };
  }

  async function readCodexProviderSessionUsage(reference) {
    const threadId = reference?.providerSessionId;
    if (!threadId) return null;
    const live = codexRuntime.tokenUsageForThread(threadId);
    return live ?? null;
  }

  return {
    resumeCodexProviderSession, probeCodexProviderBinding, deleteCodexProviderSession, renameCodexProviderSession, readCodexProviderAccountUsage, readCodexProviderSessionUsage,
    interruptCodexProviderSession, updateCodexProviderConfiguration,
    updateCodexProviderPermissions, respondCodexProviderApproval, respondCodexProviderUserInput
  };
}
