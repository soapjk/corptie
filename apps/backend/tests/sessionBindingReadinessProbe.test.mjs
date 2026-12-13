import assert from "node:assert/strict";
import test from "node:test";
import { SessionBindingReadinessProbe } from "../src/application/sessionBindingReadinessProbe.mjs";

function fixture(options = {}) {
  let reference = {
    sessionId: "session:one",
    logicalSessionId: "logical:one",
    bindingId: "binding:one",
    providerId: "provider:one",
    providerSessionId: "provider-session:one"
  };
  const changed = [];
  let calls = 0;
  const coordinator = new SessionBindingReadinessProbe({
    resolveReference: async () => ({ ...reference }),
    probe: async () => {
      calls += 1;
      if (options.gate) await options.gate;
      if (options.error) throw options.error;
      return { prepared: true };
    },
    onChanged: (sessionId) => changed.push(sessionId)
  });
  return {
    coordinator, changed,
    calls: () => calls,
    replaceBinding: (bindingId) => { reference = { ...reference, bindingId }; }
  };
}

test("binding verification publishes verifying then ready and coalesces concurrent probes", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture({ gate });
  const first = f.coordinator.verify("session:one");
  const second = f.coordinator.verify("session:one");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    f.coordinator.readiness("logical:one", "binding:one").reasonCode,
    "BINDING_RUNTIME_VERIFYING"
  );
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(left.ready, true);
  assert.equal(right.ready, true);
  assert.equal(f.calls(), 1);
  assert.equal(f.coordinator.readiness("logical:one", "binding:one"), null);
  assert.deepEqual(f.changed, ["session:one", "session:one"]);
});

test("rechecking an already-ready binding does not publish a transient not-ready state", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture();
  await f.coordinator.verify("session:one");
  assert.equal(f.coordinator.readiness("logical:one", "binding:one"), null);

  f.coordinator.probe = async () => {
    await gate;
    return { prepared: true };
  };
  const verification = f.coordinator.verify("session:one");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    f.coordinator.readiness("logical:one", "binding:one"),
    null,
    "a per-dispatch safety probe must preserve the last verified-ready UI projection"
  );
  release();
  assert.equal((await verification).ready, true);
  assert.deepEqual(
    f.changed,
    ["session:one", "session:one"],
    "ready-to-ready rechecks must not invalidate the client projection"
  );
});

test("message dispatch reuses the exact ready binding without probing again", async () => {
  const f = fixture();
  const first = await f.coordinator.verify("session:one");
  assert.equal(first.ready, true);
  assert.equal(f.calls(), 1);

  f.coordinator.probe = async () => {
    throw new Error("a cached dispatch must not reach the Provider probe");
  };
  const cached = await f.coordinator.verify("session:one", { reuseReady: true });

  assert.equal(cached.ready, true);
  assert.equal(cached.cached, true);
  assert.equal(f.calls(), 1);
  assert.equal(f.coordinator.readiness("logical:one", "binding:one"), null);
});

test("failed dispatch invalidation makes the next message probe again", async () => {
  const f = fixture();
  await f.coordinator.verify("session:one");
  assert.equal(f.calls(), 1);

  assert.equal(f.coordinator.invalidateBinding({
    sessionId: "session:one",
    logicalSessionId: "logical:one",
    bindingId: "binding:one"
  }), true);
  assert.equal(f.coordinator.readiness("logical:one", "binding:one"), undefined);

  const verification = await f.coordinator.verify("session:one", { reuseReady: true });
  assert.equal(verification.ready, true);
  assert.equal(verification.cached, undefined);
  assert.equal(f.calls(), 2);
});

test("Provider failure becomes binding-scoped not-ready state", async () => {
  const f = fixture({
    error: Object.assign(new Error("thread missing"), { code: "PROVIDER_SESSION_UNAVAILABLE" })
  });
  const result = await f.coordinator.verify("session:one");
  assert.equal(result.ready, false);
  assert.equal(result.readiness.reasonCode, "PROVIDER_SESSION_UNAVAILABLE");
  assert.match(result.readiness.message, /no longer exists/i);
  assert.equal(
    f.coordinator.readiness("logical:one", "binding:one").state,
    "not_ready"
  );
  assert.equal(f.coordinator.readiness("logical:one", "binding:other"), undefined);
});

test("a write racing preparation leaves the binding available for the next queue drain", async () => {
  const f = fixture();
  const resolve = f.coordinator.resolveReference;
  let busy = true;
  f.coordinator.resolveReference = (id, options) => {
    if (busy && options?.prepareMessage) throw Object.assign(new Error("Session policy is changing."), { code: "SESSION_BUSY" });
    return resolve(id);
  };
  const pending = await f.coordinator.verify("session:one", {reuseReady: true});
  assert.equal(pending.readiness.reasonCode, "SESSION_BUSY");
  assert.equal(f.coordinator.readiness("logical:one", "binding:one"), undefined);
  busy = false;
  assert.equal((await f.coordinator.verify("session:one", {reuseReady: true})).ready, true);
  assert.equal(f.coordinator.activeReference("session:one").bindingId, "binding:one");
});

test("a route change during verification never marks the replacement binding ready", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture({ gate });
  const verification = f.coordinator.verify("session:one");
  await new Promise((resolve) => setImmediate(resolve));
  f.replaceBinding("binding:two");
  release();
  const result = await verification;
  assert.equal(result.ready, false);
  assert.equal(result.readiness.reasonCode, "SESSION_BINDING_CHANGED");
  assert.equal(
    f.coordinator.readiness("logical:one", "binding:two").reasonCode,
    "SESSION_BINDING_CHANGED"
  );
});

for (const invalidation of ["binding", "provider"]) {
  for (const lateFailure of [false, true]) {
    test(`${invalidation} invalidation prevents late ${lateFailure ? "failure" : "success"} overwriting fresh readiness`, async () => {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const f = fixture({ gate, error: lateFailure ? new Error("old failure") : null });
      const old = f.coordinator.verify("session:one");
      await new Promise(resolve => setImmediate(resolve));
      if (invalidation === "provider") f.coordinator.invalidateProvider("provider:one");
      else f.coordinator.invalidateBinding({ logicalSessionId: "logical:one", bindingId: "binding:one" });
      f.coordinator.probe = async () => ({ fresh: true });
      assert.equal((await f.coordinator.verify("session:one")).ready, true);
      release();
      const stale = await old;
      assert.equal(stale.ready, false);
      assert.equal(stale.readiness.reasonCode, "BINDING_VERIFICATION_SUPERSEDED");
      assert.equal(f.coordinator.readiness("logical:one", "binding:one"), null);
      assert.equal(f.coordinator.inFlight.size, 0);
    });
  }
}

test("a timeout is distinct from a missing Session and exposes no RPC details", async () => {
  const f = fixture({ error: Object.assign(new Error("private rpc metadata"), {
    code: "PROVIDER_RPC_TIMEOUT", remoteDisposition: "unknown", safeToRetry: false
  }) });
  const result = await f.coordinator.verify("session:one");
  assert.equal(result.ready, false);
  assert.equal(result.readiness.reasonCode, "PROVIDER_RPC_TIMEOUT");
  assert.match(result.readiness.message, /remote result is unknown/);
  assert.ok(!result.readiness.message.includes("private rpc metadata"));
});

test("invalidating and reverifying the same binding never revives an earlier dispatch guard", async () => {
  const f = fixture();
  const ref = { sessionId: "session:one", logicalSessionId: "logical:one", bindingId: "binding:one" };
  await f.coordinator.verify(ref.sessionId);
  const old = f.coordinator.dispatchGuard(ref);
  old();
  f.coordinator.invalidateProvider("provider:one");
  assert.throws(old, { code: "SESSION_BINDING_CHANGED", dispatchState: "not_sent" });
  await f.coordinator.verify(ref.sessionId);
  assert.throws(old, { code: "SESSION_BINDING_CHANGED" });
  f.coordinator.dispatchGuard(ref)();
});

test("a pending route write immediately withdraws the send proof until all writers settle", async () => {
  const f = fixture();
  const ref = { sessionId: "session:one", logicalSessionId: "logical:one", bindingId: "binding:one" };
  await f.coordinator.verify(ref.sessionId);
  const old = f.coordinator.dispatchGuard(ref);
  assert.equal(f.coordinator.activeReference(ref.sessionId).bindingId, ref.bindingId);
  assert.equal(f.coordinator.activeReference(ref.logicalSessionId).bindingId, ref.bindingId);
  const pending = Promise.withResolvers();
  const first = f.coordinator.withRouteWrite(ref.logicalSessionId, () => pending.promise);
  await f.coordinator.withRouteWrite(ref.logicalSessionId, async () => {});
  assert.equal(f.coordinator.activeReference(ref.sessionId), null);
  try {
    assert.throws(old, { code: "SESSION_BINDING_CHANGED" });
    assert.equal((await f.coordinator.verify(ref.sessionId)).ready, false);
    assert.equal(f.calls(), 1);
  } finally {
    pending.resolve();
    await first;
  }
  assert.equal((await f.coordinator.verify(ref.sessionId)).ready, true);
  assert.throws(old, { code: "SESSION_BINDING_CHANGED" });
});

test("page opens and first dispatch share the cold read and probe; a warm reopen has no store activity", async () => {
  let reads = 0, probes = 0, notifications = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const reference = { sessionId: "chat", logicalSessionId: "logical", bindingId: "binding", routingVersion: 1 };
  const service = new SessionBindingReadinessProbe({
    resolveReference: async () => { reads++; await blocked; return reference; },
    probe: async () => { probes++; return { ready: true }; },
    onChanged: () => notifications++,
    preparationLimits: { deferRestore: true },
    preparationPersistence: { read: () => assert.fail("warmup read persistence"), write: () => assert.fail("warmup wrote persistence") }
  });
  const first = service.warmForOpen("chat");
  const second = service.warmForOpen("chat");
  const send = service.verify("chat", { reuseReady: true });
  assert.equal(reads, 1);
  release();
  for (const result of await Promise.all([first, second, send])) assert.equal(result.ready, true);
  assert.equal(probes, 1);
  assert.equal(reads, 2); // initial cold route plus the existing post-probe binding check
  assert.equal((await service.warmForOpen("chat")).cached, true);
  assert.equal((await service.warmForOpen("logical")).cached, true);
  assert.equal(reads, 2);
  assert.equal(notifications, 0);
});

test("speculative preparation cannot replace a missing thread or publish a verifying state", async () => {
  let calls = 0;
  const service = new SessionBindingReadinessProbe({
    resolveReference: async id => ({ sessionId: id, bindingId: "b" }),
    canWarm: ref => ref.sessionId !== "host-executed",
    probe: async () => { calls++; throw Object.assign(new Error("thread not found"), { code: "THREAD_NOT_FOUND" }); },
    recoverMissing: () => assert.fail("page open attempted recovery"),
    onChanged: () => assert.fail("page open published a durable projection")
  });
  assert.equal((await service.warmForOpen("host-executed")).skipped, true);
  assert.equal((await service.warmForOpen("history")).ready, false);
  assert.equal(calls, 1);
  assert.equal(service.readiness("history", "b"), undefined);
});

test("refreshing a prepared context preserves an in-flight guard for the same verified binding", async () => {
  const {coordinator} = fixture();
  const resolve = coordinator.resolveReference;
  let epoch = 1;
  coordinator.ordinaryMessageEpoch = () => epoch;
  coordinator.resolveReference = async (...args) => ({...await resolve(...args), ordinaryScopeEpoch: epoch});
  await coordinator.verify("session:one");
  const reference = coordinator.activeReference("session:one");
  const guard = coordinator.dispatchGuard(reference);
  epoch++;
  const refreshed = await coordinator.prepareForDispatch(reference);
  assert.notEqual(refreshed, reference);
  guard();
  coordinator.invalidateBinding(refreshed);
  await coordinator.verify("session:one");
  assert.throws(guard, {code:"SESSION_BINDING_CHANGED"});
});
