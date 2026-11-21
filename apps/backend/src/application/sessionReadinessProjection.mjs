import { withResolvedSessionActions } from "../agent-provider/sessionActions.mjs";
import { withSessionReadiness } from "./sessionReadiness.mjs";
import { supportsReadOnlyDiscussion } from "./workChatReadOnlyTurnService.mjs";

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
  let pendingReadiness = Promise.resolve(), generation = 0;
  function setProviderRuntimeReadiness(providerId, readiness) {
    const resolved = agentProviderRegistry.resolveId(providerId) ?? providerId;
    const next = structuredClone(readiness);
    const update = pendingReadiness.catch(() => {}).then(async () => {
      if (JSON.stringify(providerRuntimeReadiness.get(resolved)) === JSON.stringify(next)) return;
      if (next?.state !== "ready") readBindingProbe?.()?.invalidateProvider(resolved);
      const descriptor = agentProviderRegistry.descriptors().find(provider => provider.id === resolved);
      await store.touchClientProviderReadiness([resolved, ...(descriptor?.aliases ?? [])]);
      providerRuntimeReadiness.set(resolved, next);
      generation += 1;
      scheduleStateSyncPublish();
    });
    pendingReadiness = update;
    // Some runtime observers are event callbacks. Keep the rejected barrier so
    // readers fail closed, but do not create an unhandled rejection for them.
    update.catch(() => {});
    return update;
  }
  const providers = () => agentProviderRegistry.descriptors().map(provider => ({
    id: provider.id, aliases: provider.aliases ?? [],
    readOnlyDiscussion: supportsReadOnlyDiscussion(agentProviderRegistry, provider.id)
  }));
  async function decorateSessionForClient(session, options = {}) {
    if (!session) return session;
    await pendingReadiness;
    const { __clientReadiness, ...plain } = session;
    const facts = __clientReadiness ?? (await store.readClientReadinessSnapshots([session.id], { providers: providers() }))[0] ?? {};
    const decorated = { ...withResolvedSessionActions(plain, agentProviderRegistry) };
    if (facts.mailbox) {
      decorated.mailboxPendingCount = facts.mailbox.pendingCount;
      decorated.mailboxUnreadCount = facts.mailbox.unreadCount;
    }
    decorated.verificationPause = facts.verificationPause ?? null;
    decorated.executionWait = facts.executionWait ?? null;
    if (decorated.executionWait && !["running", "blocked"].includes(decorated.executionStatus ?? decorated.status)) {
      decorated.activityStatus = decorated.executionWait.message;
    }
    const identity = decorated.external?.provider ?? decorated.provider;
    const providerId = identity ? agentProviderRegistry.resolveId(identity) : null;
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
  decorateSessionForClient.providerPolicies = providers;
  decorateSessionForClient.waitForProjection = () => pendingReadiness;
  decorateSessionForClient.projectionGeneration = () => generation;
  return { setProviderRuntimeReadiness, decorateSessionForClient };
}
