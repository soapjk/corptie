import { upgradeConflictResolutionWritableRoots } from "../runtime/conflictResolutionWorkspacePermissions.mjs";
import { codexPermissionsForSession, codexRuntimeWorkspaceRoots, codexTurnPermissionOptions } from "../utils/codexPermissions.mjs";
import { codexTurnRuntimeConfig } from "../utils/codexRuntimeConfig.mjs";
import { normalizeSessionMessageLatencyTrace, logSessionMessageLatency } from "../utils/sessionMessageLatency.mjs";
import { workspaceTransitionBlocksWork } from "../runtime/workspaceTransitionBarrier.mjs";
import { sessionBusyBeforeDispatch } from "../utils/dispatchDecision.mjs";

// Concrete dispatch protocol only. Session queueing, readiness and durable
// lifecycle projection remain in the provider-neutral application services.
export function createCodexTurnDispatcher({
  store, codexRuntime, resolvePreparedWorkspaceRoute, bumpChoiceGeneration,
  ensureCodexSessionPermissions,
  collaborationThreadOptionsForSession
}) {
  async function prepareCodexTurn(reference, context = {}) {
    const options = context.options ?? context;
    const sessionId = reference.sessionId;
    const latencyTrace = normalizeSessionMessageLatencyTrace(context.latencyTrace ?? {}, {
      sessionId: reference.logicalSessionId ?? sessionId
    });
    const snapshot = await store.readSessionExecutionContext({ sessionId, logicalSessionId: reference.logicalSessionId });
    const logicalRoute = snapshot.logicalSession;
    if (!snapshot.session || snapshot.session.archived || snapshot.session.deletedAt) {
      throw Object.assign(new Error("Session is unavailable."), { code: "SESSION_UNAVAILABLE", dispatchState: "not_sent" });
    }
    if (workspaceTransitionBlocksWork(logicalRoute)) {
      throw sessionBusyBeforeDispatch("The Session is switching workspaces; queued work will resume after the route commits.");
    }
    if (reference.bindingId && (logicalRoute?.activeBinding?.bindingId !== reference.bindingId
        || logicalRoute.activeBinding.providerSessionId !== reference.providerSessionId
        || (reference.routingVersion != null && logicalRoute.routingVersion !== reference.routingVersion))) {
      throw Object.assign(new Error("Session binding changed before Codex dispatch."), {
        code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent"
      });
    }
    const threadId = reference.providerSessionId;
    const routeResolution = logicalRoute
      ? await resolvePreparedWorkspaceRoute(snapshot, threadId)
      : null;
    const activeRoute = routeResolution?.route ?? null;
    logSessionMessageLatency(latencyTrace, "workspace_route_resolved", {
      cacheHit: routeResolution?.cacheHit === true
    });
    const permissionsStartedAt = Date.now();
    const managed = await ensureCodexSessionPermissions(snapshot.session);
    logSessionMessageLatency(latencyTrace, "permissions_resolved", {
      durationMs: Date.now() - permissionsStartedAt
    });
    const activeCwd = activeRoute?.cwd ?? logicalRoute?.activeBinding?.boundCwd ?? managed.external?.cwd;
    const effectivePermissions = context.sessionContext?.delegatedPermissions ?? managed;
    const permissions = codexPermissionsForSession(effectivePermissions);
    const existingRoots = codexRuntimeWorkspaceRoots(logicalRoute, activeCwd);
    // An integration checkout needs its own Git metadata, never a sandbox bypass.
    const runtimeWorkspaceRoots = context.sessionContext?.delegatedWorktrees ??
      (permissions.sandbox === "workspace-write" && existingRoots?.length === 1
        ? await upgradeConflictResolutionWritableRoots({ path: activeCwd, worktreeId: logicalRoute?.worktreeId }, existingRoots)
        : existingRoots);
    const toolContextStartedAt = Date.now();
    logSessionMessageLatency(latencyTrace, "tool_context_started");
    const useFreshGateway = threadId === reference.providerSessionId
      && codexRuntime.hasFreshStartupGateway?.(threadId, activeCwd, runtimeWorkspaceRoots, sessionId, logicalRoute?.activeBinding?.bindingId);
    const threadOptions = useFreshGateway ? null : context.publishedToolOptions ?? await collaborationThreadOptionsForSession(sessionId);
    logSessionMessageLatency(latencyTrace, "tool_context_completed", {
      durationMs: Date.now() - toolContextStartedAt
    });
    const resumeStartedAt = Date.now();
    logSessionMessageLatency(latencyTrace, "thread_resume_started");
    let resumeResult;
    try {
      resumeResult = useFreshGateway ? { alreadyLoaded: true } : await codexRuntime.ensureThreadResumed(threadId, {
        cwd: activeCwd,
        runtimeWorkspaceRoots,
        ...threadOptions,
        ...permissions
      });
    } catch (error) {
      if (error.code === "PROVIDER_SESSION_UNAVAILABLE" && error.safeToRetry === true) {
        Object.assign(error, { dispatchState: "not_sent", recoveryAction: "replace_provider_binding", replacementReason: error.code });
      }
      throw error;
    }
    logSessionMessageLatency(latencyTrace, "thread_resume_completed", {
      durationMs: Date.now() - resumeStartedAt,
      skipped: resumeResult?.alreadyLoaded === true
    });
    const turnRuntime = codexTurnRuntimeConfig(managed, options);
    const turnOptions = {
      cwd: activeCwd,
      model: turnRuntime.model,
      reasoningEffort: turnRuntime.reasoningEffort,
      serviceTier: managed.external?.currentServiceTier ?? undefined,
      additionalContext: context.sessionContext?.prompt ? {
        ...(options.additionalContext ?? {}),
        "corptie-session-context": {
          kind: "application",
          value: context.sessionContext.prompt
        }
      } : options.additionalContext,
      ...codexTurnPermissionOptions(effectivePermissions, { runtimeWorkspaceRoots })
    };
    let submitted = false;
    return async (value, assertCurrent) => {
      if (submitted) throw Object.assign(new Error("Codex Turn has already been submitted."), {
        code: "MESSAGE_DELIVERY_ALREADY_CLAIMED"
      });
      assertCurrent();
      submitted = true;
      const turnStartedAt = Date.now();
      logSessionMessageLatency(latencyTrace, "turn_start_requested");
      const result = await codexRuntime.startTurn(threadId, value, { ...turnOptions, assertDispatchCurrent: assertCurrent,
        waitForProviderAcknowledgement: context.waitForProviderAcknowledgement });
      logSessionMessageLatency(latencyTrace, "turn_start_accepted", {
        durationMs: Date.now() - turnStartedAt, turnId: result.turn?.id ?? null
      });
      return { ...result, turnId: result?.turn?.id, delivery: "accepted" };
    };
  }

  async function sendCodexProviderMessage(reference, value, context = {}) {
    const submit = await prepareCodexTurn(reference, context);
    context.assertDispatchCurrent?.();
    bumpChoiceGeneration(reference.sessionId);
    // Enqueue before new Turn events so a late clear cannot erase newer choices.
    Promise.resolve(store.clearActiveChoicePrompt(reference.sessionId)).catch(error => {
      console.warn("[codex-choice] clear failed", reference.sessionId, error.code ?? error.name);
    });
    return submit(value, () => {
      context.signal?.throwIfAborted();
      context.assertDispatchCurrent?.();
    });
  }

  return { prepareCodexTurn, sendCodexProviderMessage };
}
