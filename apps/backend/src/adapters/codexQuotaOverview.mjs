// Default-account reads are owned by accountQuotaMonitor. Other profiles never
// become the execution account and never enter the durable monitor.
export function createCodexQuotaOverview({ accounts, monitor, runtime, now = Date.now, interval = 300_000 }) {
  const cache = new Map();
  const pending = new Map();
  const waiting = [];
  let running = 0;

  async function limited(operation) {
    if (running >= 2) await new Promise(resolve => waiting.push(resolve));
    else running++;
    try { return await operation(); }
    finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  }

  function valid(item, identity) {
    const record = accounts.record(item.id);
    return record.identity === identity
      && (accounts.registry.current.profileId === record.profileId) === item.current
      && !["interrupted_update", "signing_in"].includes(record.state);
  }

  function independent(item, profile, identity, previous) {
    const existing = pending.get(item.id);
    if (existing?.identity === identity) return existing.promise;
    const promise = limited(async () => {
      if (!valid(item, identity)) return null;
      const attemptedAt = now();
      let result;
      try {
        const account = await runtime.readAccountRateLimitsForProfile(profile);
        if (!account?.available) throw new Error("Missing quota");
        result = { account, observedAt: now(), attemptedAt, failed: false };
      } catch {
        result = { ...previous, attemptedAt, failed: true };
      }
      if (!valid(item, identity) || (await accounts.status(accounts.record(item.id))).state !== "ready") return null;
      cache.set(item.id, { identity, result });
      return result;
    }).finally(() => {
      if (pending.get(item.id)?.promise === promise) pending.delete(item.id);
    });
    pending.set(item.id, { identity, promise });
    return promise;
  }

  async function read(item, refresh) {
    const record = accounts.record(item.id);
    const profile = accounts.profile(record);
    const identity = record.identity;
    if (record.kind === "apiKey") return { ...item, state: "unsupported" };
    const status = await accounts.status(record);
    if (status.state !== "ready" && !(item.current && status.state === "external")) {
      cache.delete(item.id);
      return { ...item, state: "loginRequired" };
    }
    let result;
    if (item.current) {
      result = await monitor.readSnapshot(refresh);
    } else {
      if (!identity || profile.mode !== "isolated") return { ...item, state: "currentOnly" };
      const saved = cache.get(item.id);
      if (saved?.identity === identity) result = saved.result;
      if (refresh && (!result || now() - result.attemptedAt >= interval)) {
        result = await independent(item, profile, identity, result);
      }
    }
    if (!valid(item, identity)) return null;
    const account = result?.account;
    const plan = account?.rateLimits?.planType ?? Object.values(account?.rateLimitsByLimitId ?? {}).find(l => l?.planType)?.planType;
    // On a cold read the client follows up once to join the monitor's first in-flight refresh.
    const state = result?.failed ? "failed" : !account ? (item.current && refresh ? "unavailable" : "pending")
      : now() - result.observedAt > interval * 2 ? "stale" : "ready";
    return { ...item, state, account, observedAt: result?.observedAt ?? null,
      plan: typeof plan === "string" && /^[a-z0-9 _-]{1,50}$/i.test(plan) && !["unknown", "unspecified"].includes(plan.toLowerCase()) ? plan : null };
  }

  return async function readAccountQuotaOverview({ refresh = false, accountId } = {}) {
    const items = accounts.settingsAccounts();
    const visible = new Set(items.map(item => item.id));
    for (const id of cache.keys()) if (!visible.has(id)) cache.delete(id);
    const active = accounts.registry.current.profileId;
    const rows = await Promise.all(items.map(async item => {
      try { return await read(item, refresh && (!accountId || item.id === accountId)); }
      catch { return { ...item, state: "failed" }; }
    }));
    if (accounts.registry.current.profileId !== active) throw new Error("Account selection changed");
    return rows.filter(row => row && accounts.state.accounts[row.id]
      && !accounts.state.accounts[row.id].deletedAt && !accounts.state.accounts[row.id].removedFromListAt)
      .sort((left, right) => Number(right.current) - Number(left.current));
  };
}
