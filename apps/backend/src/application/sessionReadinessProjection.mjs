import { isSqliteLockError } from "../utils/sqliteLockError.mjs";
import { withResolvedSessionActions } from "../agent-provider/sessionActions.mjs";
import { withSessionReadiness } from "./sessionReadiness.mjs";

// Runtime observations remain on the host. Durable facts come from one named
// Worker snapshot, including mailbox, route, Tool schema and execution barriers.
export function createSessionReadinessProjection({
  store, agentProviderRegistry, scheduleStateSyncPublish,
  readBindingProbe, readFallbackBindingReadiness = () => null
}) {
  const providerRuntimeReadiness = new Map(agentProviderRegistry.descriptors().map(provider => [provider.id, {
    state: "not_ready", reasonCode: "PROVIDER_INITIALIZING",
    message: `${provider.displayName} is preparing to accept Session messages.`, retryable: true
  }]));
  const updatesByProvider = new Map();
  let generation = 0;
  const deferredObservations = new Map();
  function setProviderRuntimeReadiness(providerId, readiness) {
    const resolved = agentProviderRegistry.resolveId(providerId) ?? providerId;
    const next = structuredClone(readiness);
    const previous = deferredObservations.get(resolved);
    if (previous?.timer) clearTimeout(previous.timer);
    const observation = { timer: null };
    deferredObservations.set(resolved, observation);
    const pending = updatesByProvider.get(resolved) ?? Promise.resolve();
    const update = pending.catch(() => {}).then(async () => {
      if (deferredObservations.get(resolved) !== observation
        || JSON.stringify(providerRuntimeReadiness.get(resolved)) === JSON.stringify(next)) return;
      if (next?.state !== "ready") readBindingProbe?.()?.invalidateProvider(resolved);
      const descriptor = agentProviderRegistry.descriptors().find(provider => provider.id === resolved);
      try {
        await store.touchClientProviderReadiness([resolved, ...(descriptor?.aliases ?? [])]);
      } catch (error) {
        if (!canRetryReadinessWrite(error)) throw error;
        // Keep serving the last published revision. The retry waits outside
        // the read barrier, and a newer Provider observation supersedes it.
        if (deferredObservations.get(resolved) === observation) {
          observation.timer = setTimeout(() => {
            if (deferredObservations.get(resolved) === observation) {
              setProviderRuntimeReadiness(resolved, next);
            }
          }, 1_000);
          observation.timer.unref?.();
        }
        return;
      }
      providerRuntimeReadiness.set(resolved, next);
      generation += 1;
      scheduleStateSyncPublish();
    });
    updatesByProvider.set(resolved, update);
    // Some runtime observers are event callbacks. Keep the rejected barrier so
    // readers fail closed, but do not create an unhandled rejection for them.
    update.catch(() => {});
    return update;
  }
  async function decorateSessionForClient(session, options = {}) {
    if (!session) return session;
    const identity = session.external?.provider ?? session.provider;
    const providerId = identity ? agentProviderRegistry.resolveId(identity) : null;
    await updatesByProvider.get(providerId);
    const { __clientReadiness, ...plain } = session;
    const facts = __clientReadiness ?? (await store.readClientReadinessSnapshots([session.id]))[0] ?? {};
    const decorated = { ...withResolvedSessionActions(plain, agentProviderRegistry) };
    if (plain.awaitingStartupBinding) return withSessionReadiness(decorated);
    if (facts.mailbox) {
      decorated.mailboxPendingCount = facts.mailbox.pendingCount;
      decorated.mailboxUnreadCount = facts.mailbox.unreadCount;
    }
    decorated.verificationPause = facts.verificationPause ?? null;
    decorated.executionWait = facts.executionWait ?? null;
    if (decorated.executionWait && !["running", "blocked"].includes(decorated.executionStatus ?? decorated.status)) {
      decorated.activityStatus = decorated.executionWait.message;
    }
    const logical = facts.logicalSession ?? null, binding = logical?.activeBinding ?? null;
    const probed = logical?.logicalSessionId ? readBindingProbe?.()?.readiness(
      logical.logicalSessionId, binding?.bindingId ?? binding?.providerThreadId ?? null
    ) : null;
    const bindingRuntime = probed === undefined ? readFallbackBindingReadiness(logical.logicalSessionId) : probed;
    return withSessionReadiness(decorated, {
      logicalSession: logical, requireActiveBinding: options.requireActiveBinding !== false,
      providerRuntime: providerId ? providerRuntimeReadiness.get(providerId) : null,
      bindingRuntime: bindingRuntime ?? (providerId
        ? await agentProviderRegistry.get(providerId).accountSwitchReadiness?.(binding?.providerThreadId ?? decorated.external?.threadId) : null),
      toolMaterialization: facts.toolMaterialization, readOnly: options.readOnly === true
    });
  }
  decorateSessionForClient.waitForProjection = () => Promise.all(updatesByProvider.values());
  decorateSessionForClient.projectionGeneration = () => generation;
  return { setProviderRuntimeReadiness, decorateSessionForClient };
}

function canRetryReadinessWrite(error) {
  if (error?.committed || error?.outcome === "unknown") return false;
  if (error?.code === "STORE_QUEUE_TIMEOUT") return error.outcome === "not_submitted";
  return isSqliteLockError(error);
}
