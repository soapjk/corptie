import { logError } from "../utils/errorDiagnostics.mjs";

// The backend timer owns upstream reads. Every client path reads the same durable snapshot.
export function createAccountQuotaMonitor({ store, providerId, currentScope, fetchQuota, intervalMs = 300_000, now = Date.now }) {
  let timer, pending, lastScope, nextAttemptAt = 0;
  const key = scope => "account-quota/v1/" + JSON.stringify([providerId, scope]);

  async function readSnapshot(waitForRefresh = false) {
    const scope = currentScope();
    if (waitForRefresh && pending) await pending;
    const record = scope && await store.getRuntimeState(key(scope));
    if (scope !== currentScope()) throw Object.assign(new Error("Account changed during quota read"), { status: 409 });
    return record;
  }

  async function read(model) {
    const record = await readSnapshot();
    return {
      account: { ...(record?.account ?? { available: false }), provider: providerId, model },
      accountFresh: Boolean(record?.account && !record.failed && now() - record.observedAt <= intervalMs * 2),
      accountLoadFailed: record?.failed === true
    };
  }

  async function update() {
    const scope = currentScope();
    if (!scope || (scope === lastScope && now() < nextAttemptAt)) return;
    const previous = await store.getRuntimeState(key(scope));
    if (scope !== currentScope()) return;
    lastScope = scope;
    nextAttemptAt = (previous?.attemptedAt ?? -Infinity) + intervalMs;
    if (now() < nextAttemptAt) return;
    const attemptedAt = now();
    nextAttemptAt = attemptedAt + intervalMs;
    let record;
    try {
      const value = await fetchQuota();
      if (!value || value.available === false) throw new Error("Provider returned no account quota");
      record = { account: { ...value, accountScope: scope }, observedAt: now(), attemptedAt, failed: false };
    } catch (error) {
      logError("account-quota.refresh", error, { providerId });
      record = { ...previous, attemptedAt, failed: true };
    }
    if (scope === currentScope()) await store.setRuntimeState(key(scope), record);
  }

  function refresh() {
    pending ??= update().finally(() => { pending = null; });
    return pending;
  }
  function tick() {
    void refresh().catch(error => logError("account-quota.store", error, { providerId }));
  }
  return {
    providerId, read, readSnapshot, refresh,
    start() {
      if (timer) return;
      tick();
      // Notice account switches promptly without polling the Provider on each tick.
      timer = setInterval(tick, Math.min(15_000, intervalMs));
      timer.unref();
    },
    async stop() { clearInterval(timer); timer = null; await pending; }
  };
}
