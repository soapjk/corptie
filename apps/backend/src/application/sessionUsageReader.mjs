import { logError } from "../utils/errorDiagnostics.mjs";
import { loadSessionUsageSnapshot } from "./sessionUsageSnapshot.mjs";

// Stored context usage is authoritative; account quota refresh goes through the
// shared Session application service, never a concrete Provider transport.
export function createSessionUsageReader({
  store, sessionApplicationService, quotaMonitor, publishTimeline, resetForecastForSession, readOnly = false
}) {
  const recent = new Map();
  const pending = new Map();
  const pendingAccounts = new Map();
  const accountKey = (providerId, model) => JSON.stringify([providerId, model]);
  const readStored = (providerId, model) => pendingAccounts.get(accountKey(providerId, model))
    ?? store.getProviderModelUsage(providerId, model);
  const currentScope = (sessionId, providerId) => sessionApplicationService.accountUsageScope?.(sessionId, providerId);

  async function refreshAccount(sessionId, providerId, key, scope) {
    if (!key) return sessionApplicationService.readAccountUsage(sessionId);
    let load = pending.get(key);
    if (!load) {
      load = Promise.resolve().then(async () => {
        const value = await sessionApplicationService.readAccountUsage(sessionId);
        if (!value || await currentScope(sessionId, providerId) !== scope) return null;
        if (value.available !== false) {
          recent.delete(key);
          if (recent.size >= 64) recent.delete(recent.keys().next().value);
          recent.set(key, { value, expires: performance.now() + 15_000 });
        }
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, load);
    }
    return load;
  }

  /** Account quota + context usage of one Session; shared by the desktop route and the paired-device gateway. */
  async function readSessionUsage(sessionId, session = undefined, { requireFreshAccount = false } = {}) {
    if (session === undefined) session = await store.getSession(sessionId);
    if (!session) return Promise.reject(new Error("Session not found."));
    if (readOnly && requireFreshAccount) {
      return Promise.reject(Object.assign(new Error("Account usage refresh is disabled in read-only preview."), {
        code: "DEVELOPMENT_PREVIEW_READ_ONLY", status: 403
      }));
    }
    const logical = await store.getLogicalSessionByLegacySessionId?.(sessionId);
    const route = logical?.activeBinding ?? null;
    const providerId = route?.providerId ?? session.external?.provider ?? "unknown";
    const model = session.external?.currentModel ?? null;
    const storedContext = await store.getSessionContextUsage(sessionId);
    const contextMatchesRoute = storedContext
      && storedContext.providerId === providerId
      && (storedContext.model ?? null) === model
      && (!storedContext.bindingId || !route?.bindingId || storedContext.bindingId === route.bindingId);
    if (providerId === quotaMonitor?.providerId) {
      const quota = await quotaMonitor.read(model);
      if (requireFreshAccount && !quota.accountFresh) {
        throw Object.assign(new Error("No current account quota snapshot"), { code: "ACCOUNT_USAGE_REFRESH_FAILED" });
      }
      return { ...quota, context: contextMatchesRoute ? storedContext.context : null, contextLoadFailed: false,
        resetForecast: resetForecastForSession(session),
        route: { providerId, model, bindingId: route?.bindingId ?? null,
          routingVersion: route?.routingVersion ?? logical?.routingVersion ?? null } };
    }
    const storedProviderModel = await readStored(providerId, model);
    const scope = readOnly ? null : await currentScope(sessionId, providerId);
    const key = scope ? JSON.stringify([providerId, scope, model]) : null;
    const previous = key ? recent.get(key) : null;
    const cached = !requireFreshAccount && previous && previous.expires > performance.now() ? previous.value : null;
    const storedAccount = storedProviderModel?.account;
    const fallbackAccount = cached ?? ((!scope || storedAccount?.accountScope === scope) ? storedAccount : null) ?? {
      available: false, provider: providerId, model
    };
    const snapshot = await loadSessionUsageSnapshot({
      // A quota read can resume a Provider runtime. Preview must use only
      // stored values, including when the UI polls this GET endpoint.
      loadAccount: async () => readOnly || cached ? null : refreshAccount(sessionId, providerId, key, scope),
      loadContext: async () => contextMatchesRoute ? storedContext.context : null,
      fallbackAccount,
      requireFreshAccount,
      persistAccount: async (account) => {
        // Adapter payload names are presentation details; ownership comes only
        // from the active route and current Session model.
        const authoritativeAccount = { ...account, provider: providerId, model, ...(scope ? { accountScope: scope } : {}) };
        const identity = accountKey(providerId, model);
        const projection = { providerId, model, account: authoritativeAccount };
        pendingAccounts.set(identity, projection);
        void Promise.resolve().then(() => store.upsertProviderModelUsage(projection)).catch(error => {
          logError("session-usage.persist", error, { stage: "persist", operation: "upsertProviderModelUsage", providerId });
        }).finally(() => {
          if (pendingAccounts.get(identity) === projection) pendingAccounts.delete(identity);
        });
        if (JSON.stringify(storedProviderModel?.account) !== JSON.stringify(authoritativeAccount)) {
          publishTimeline(sessionId);
        }

      },
      resetForecast: resetForecastForSession(session)
    });
    if (scope && scope !== await currentScope(sessionId, providerId)) {
      throw Object.assign(new Error("Execution account changed during usage read."), { code: "ACCOUNT_CHANGED", status: 409 });
    }
    return { ...snapshot,
      account: snapshot.account ? { ...snapshot.account, provider: providerId, model, ...(scope ? { accountScope: scope } : {}) } : null,
      route: {
        providerId, model, bindingId: route?.bindingId ?? null,
        routingVersion: route?.routingVersion ?? logical?.routingVersion ?? null
      }
    };
  }

  async function getGatewayUsage(sessionId = null) {
    if (!sessionId) return { available: false, provider: "codex", model: null };
    const session = await store.getSession(sessionId);
    if (!session) return { available: false, provider: "unknown", model: null };
    const logical = await store.getLogicalSessionByLegacySessionId?.(sessionId);
    const providerId = logical?.activeBinding?.providerId ?? session.external?.provider ?? "unknown";
    const model = session.external?.currentModel ?? null;
    if (providerId === quotaMonitor?.providerId) return (await quotaMonitor.read(model)).account;
    const account = (await readStored(providerId, model))?.account;
    const scope = readOnly ? null : await currentScope(sessionId, providerId);
    return account && (!scope || account.accountScope === scope) ? account : { available: false, provider: providerId, model };
  }

  return { readSessionUsage, getGatewayUsage };
}
