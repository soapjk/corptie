import assert from "node:assert/strict";
import test from "node:test";
import { createSessionUsageReader } from "../src/application/sessionUsageReader.mjs";

function fixture({ readOnly = false, persist = value => value } = {}) {
  const calls = [];
  const stored = { account: { available: true, provider: "test-provider", model: "model", remaining: 10 }, context: { tokens: 5 } };
  const service = { readAccountUsage: async () => stored.account };
  const reader = createSessionUsageReader({
    readOnly,
    store: {
      getSession: (id) => id === "one" ? { external: { provider: "test-provider", currentModel: "model" } } : null,
      getLogicalSessionByLegacySessionId: (id) => id === "one" ? { activeBinding: {
        bindingId: "binding:one", providerId: "test-provider", routingVersion: 3
      } } : null,
      getSessionContextUsage: () => ({ providerId: "test-provider", bindingId: "binding:one", model: stored.contextModel ?? "model", context: stored.context }),
      getProviderModelUsage: () => ({ account: stored.account }),
      upsertProviderModelUsage: (value) => { calls.push(["persist", value]); return persist(value); }
    },
    sessionApplicationService: service,
    publishTimeline: (id) => calls.push(["publish", id]),
    resetForecastForSession: () => null
  });
  return { calls, stored, service, reader };
}

test("account refresh preserves stored context and publishes only a changed account", async () => {
  const f = fixture();
  const unchanged = await f.reader.readSessionUsage("one");
  assert.deepEqual(unchanged.context, { tokens: 5 });
  assert.deepEqual(f.calls.map(([name]) => name), ["persist"]);
  f.calls.length = 0;
  f.service.readAccountUsage = async () => ({ available: true, remaining: 9 });
  await f.reader.readSessionUsage("one");
  assert.deepEqual(f.calls.map(([name]) => name), ["publish", "persist"]);
  assert.equal(f.calls[1][1].providerId, "test-provider");
  assert.equal(f.calls[1][1].model, "model");
  assert.deepEqual(f.calls[0], ["publish", "one"]);
});

test("failed account refresh returns stored quota without writing or publishing", async () => {
  const f = fixture();
  f.service.readAccountUsage = async () => { throw new Error("offline"); };
  assert.deepEqual(await f.reader.readSessionUsage("one"), {
    account: f.stored.account, accountFresh: false, accountLoadFailed: true, contextLoadFailed: false, context: f.stored.context, resetForecast: null,
    route: { providerId: "test-provider", model: "model", bindingId: "binding:one", routingVersion: 3 }
  });
  assert.deepEqual(f.calls, []);
  await assert.rejects(
    f.reader.readSessionUsage("one", undefined, { requireFreshAccount: true }),
    { code: "ACCOUNT_USAGE_REFRESH_FAILED" }
  );
});

test("gateway quota reads remain local and missing sessions retain their fallback contract", async () => {
  const f = fixture();
  f.service.readAccountUsage = async () => { throw new Error("must not load"); };
  assert.deepEqual(await f.reader.getGatewayUsage("one"), f.stored.account);
  assert.deepEqual(await f.reader.getGatewayUsage("missing"), { available: false, provider: "unknown", model: null });
  await assert.rejects(f.reader.readSessionUsage("missing"), /Session not found/);
  assert.deepEqual(f.calls, []);
});


test("read-only preview returns cached context and quota without calling a Provider or writing", async () => {
  const f = fixture({ readOnly: true });
  let providerReads = 0;
  f.service.readAccountUsage = async () => { providerReads++; throw new Error("Provider must not start"); };
  const usage = await f.reader.readSessionUsage("one");
  assert.deepEqual(usage.context, f.stored.context);
  assert.deepEqual(usage.account, f.stored.account);
  assert.equal(usage.accountFresh, false);
  assert.equal(usage.accountLoadFailed, false);
  assert.equal(providerReads, 0);
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.reader.readSessionUsage("one", undefined, { requireFreshAccount: true }), {
    code: "DEVELOPMENT_PREVIEW_READ_ONLY", status: 403
  });
  assert.equal(providerReads, 0);
  assert.deepEqual(f.calls, []);
});

test("read-only preview without cached quota returns unavailable without contacting a Provider", async () => {
  const f = fixture({ readOnly: true });
  delete f.stored.account;
  let providerReads = 0;
  f.service.readAccountUsage = async () => { providerReads++; return { available: true }; };
  const usage = await f.reader.readSessionUsage("one");
  assert.deepEqual(usage.account, { available: false, provider: "test-provider", model: "model" });
  assert.equal(usage.accountFresh, false);
  assert.equal(usage.accountLoadFailed, false);
  assert.equal(providerReads, 0);
  assert.deepEqual(f.calls, []);
});


test("model switches hide the previous context until a matching measurement arrives", async () => {
  const f = fixture();
  f.stored.contextModel = "previous-model";
  const switched = await f.reader.readSessionUsage("one");
  assert.equal(switched.context, null);
  assert.equal(switched.account.model, "model");
  f.stored.contextModel = "model";
  assert.deepEqual((await f.reader.readSessionUsage("one")).context, f.stored.context);
});

test("ten sessions share one quota read, while scope changes and explicit refresh fetch again", async () => {
  let scope = "account-a";
  let loads = 0;
  const session = { external: { provider: "p", currentModel: "m" } };
  const reader = createSessionUsageReader({
    store: {
      getSession: () => session,
      getSessionContextUsage: id => ({ providerId: "p", model: "m", context: { id } }),
      getProviderModelUsage: () => null,
      upsertProviderModelUsage: () => {}
    },
    sessionApplicationService: {
      accountUsageScope: () => scope,
      readAccountUsage: async () => { loads++; await new Promise(resolve => setImmediate(resolve)); return { available: true }; }
    },
    publishTimeline() {}, resetForecastForSession: () => null
  });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => reader.readSessionUsage(String(i))));
  assert.equal(loads, 1);
  assert.deepEqual(results.map(r => r.context.id), Array.from({ length: 10 }, (_, i) => String(i)));
  assert.equal(results[0].account.accountScope, "account-a");
  assert.equal((await reader.readSessionUsage("again")).accountFresh, false);
  assert.equal(loads, 1);
  scope = "account-b";
  assert.equal((await reader.readSessionUsage("next")).account.accountScope, "account-b");
  assert.equal(loads, 2);
  assert.equal((await reader.readSessionUsage("next", undefined, { requireFreshAccount: true })).accountFresh, true);
  assert.equal(loads, 3);
});

test("desktop, gateway and explicit reads across models share the backend account snapshot", async () => {
  const { createAccountQuotaMonitor } = await import("../src/application/accountQuotaMonitor.mjs");
  let clock = 1000, scope = "A", reads = 0, offline = false;
  const records = new Map();
  const store = {
    getRuntimeState: key => records.get(key),
    setRuntimeState: (key, value) => records.set(key, value),
    getSession: id => ({ external: { provider: "codex-app-server", currentModel: id } }),
    getSessionContextUsage: () => null
  };
  const quotaMonitor = createAccountQuotaMonitor({
    providerId: "codex-app-server", currentScope: () => scope,
    store, intervalMs: 100, now: () => clock,
    fetchQuota: async () => {
      reads++;
      if (offline) throw new Error("network unavailable");
      return { rateLimits: { primary: { resetsAt: 123 } }, available: true };
    }
  });
  const reader = createSessionUsageReader({ store, sessionApplicationService: {}, quotaMonitor, resetForecastForSession: () => null });
  assert.equal((await reader.readSessionUsage("first")).account.available, false);
  assert.equal(reads, 0);
  await Promise.all([quotaMonitor.refresh(), quotaMonitor.refresh()]);
  for (const model of ["first", "second"]) {
    const { account, accountFresh } = await reader.readSessionUsage(model, undefined, { requireFreshAccount: true });
    assert.equal(accountFresh, true);
    assert.equal(account.model, model);
    assert.equal(account.rateLimits.primary.resetsAt, 123);
    assert.deepEqual(await reader.getGatewayUsage(model), account);
  }
  assert.equal(reads, 1);
  clock += 101;
  offline = true;
  await quotaMonitor.refresh();
  await quotaMonitor.refresh();
  assert.equal(reads, 2);
  const stale = await reader.readSessionUsage("first");
  assert.equal(stale.accountLoadFailed, true);
  assert.equal(stale.account.rateLimits.primary.resetsAt, 123);
  await assert.rejects(reader.readSessionUsage("first", undefined, { requireFreshAccount: true }), { code: "ACCOUNT_USAGE_REFRESH_FAILED" });
  scope = "B";
  assert.equal((await reader.getGatewayUsage("first")).available, false);
  assert.equal(reads, 2);
});

test("a pending usage snapshot is immediately visible to the gateway", async () => {
  const gate = Promise.withResolvers();
  const f = fixture({ persist: () => gate.promise });
  f.service.readAccountUsage = async () => ({ available: true, remaining: 3 });
  try {
    assert.equal((await f.reader.readSessionUsage("one")).account.remaining, 3);
    assert.equal((await f.reader.getGatewayUsage("one")).remaining, 3);
  } finally { gate.resolve(); }
});
