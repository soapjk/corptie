import test from "node:test";
import assert from "node:assert/strict";
import { createProviderTerminalLifecycle } from "../src/application/providerTerminalLifecycle.mjs";

function fixture({ autoStart = true, status = "completed", mayContinue = true, suppressed = false, claim = null, switchResult = null } = {}) {
  const calls = [], pending = new Map();
  const effect = { effectId: "terminal:one", event: { type: `turn.${status}`, turnId: "turn",
    payload: { suppressAutomaticContinuation: suppressed } }, sessionId: "session", terminalStatus: status,
    mayContinue, session: { id: "session" }, logicalRoute: { logicalSessionId: "logical" } };
  pending.set(effect.effectId, effect);
  const store = {
    readPendingProviderTerminalEffects: async () => [...pending.values()],
    claimProviderTerminalEffect: claim ?? (async id => pending.has(id) ? { ...effect, claimId: "claim:one" } : null),
    settleProviderTerminalEffect: async (id, result) => { calls.push(["receipt", result.outcome]); pending.delete(id); },
    recoverProviderTerminalEffects: async () => ({ recovered: 0 })
  };
  const handle = createProviderTerminalLifecycle({ store,
    onTurnSettled: async () => calls.push(["cleanup"]),
    settleNativeTurn: async (id, turn) => calls.push(["request", id, turn]),
    flushMemoryTopics: async () => calls.push(["memory"]),
    checklistSettled: async () => calls.push(["checklist"]),
    continuePendingProviderSwitch: async logical => { assert.equal(logical.logicalSessionId, "logical"); calls.push(["switch"]); return await switchResult; },
    continuePendingWorkspaceTransition: async () => calls.push(["workspace"]),
    scheduleAgentWorkDrain: async () => calls.push(["drain"]), logger: { warn() {} }
  });
  if (autoStart) handle.start();
  return { calls, handle, effect, store };
}

test("only request sessions settle a native coordination request before draining messages", async () => {
  for (const role of ["ordinary", "summary", "request"]) {
    const f = fixture();
    f.effect.session.superAgentRole = role;
    f.effect.event.bindingId = "binding";
    await f.handle.drain();
    assert.deepEqual(f.calls.filter(([name]) => name === "request"), role === "request" ?
      [["request", "logical", { sessionId: "session", bindingId: "binding", turnId: "turn" }]] : []);
    assert.equal(f.calls[0][0], "cleanup");
    assert.equal(f.calls.at(-2)[0], "drain");
    await f.handle.close();
  }
});

for (const status of ["completed", "failed", "cancelled"]) {
  test(`${status}: a queued Provider switch finishes before work drains`, async () => {
    let finish;
    const f = fixture({ status, switchResult: new Promise(resolve => { finish = resolve; }) });
    f.handle({ event: f.effect.event });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.map(([name]) => name), ["cleanup", "memory", "checklist", "switch"]);
    finish(true);
    await f.handle.drain();
    assert.deepEqual(f.calls.slice(-2), [["drain"], ["receipt", "completed"]]);
    await f.handle.close();
  });
  test(`${status}: no pending switch preserves ordinary terminal continuation`, async () => {
    const f = fixture({ status });
    await f.handle.drain();
    assert.deepEqual(f.calls.map(([name]) => name), ["cleanup", "memory", "checklist", "switch",
      ...(status === "completed" ? ["workspace"] : []), "drain", "receipt"]);
    await f.handle.close();
  });
}

for (const settings of [{ suppressed: true }, { mayContinue: false }]) test("recovered or superseded execution cannot advance queued work", async () => {
  const f = fixture(settings);
  await f.handle.drain();
  assert.deepEqual(f.calls, [["cleanup"], ["memory"], ["receipt", "completed"]]);
  await f.handle.close();
});

test("an unknown claim never authorizes an external effect", async () => {
  const f = fixture({ claim: async () => { throw Object.assign(new Error("lost response"), { outcome: "unknown" }); } });
  await f.handle.drain();
  assert.deepEqual(f.calls, []);
  await f.handle.close();
});

for (const status of ["failed", "outcome_unknown"]) test(`a ${status} workspace switch cannot drain queued work`, async () => {
  const f = fixture({ switchResult: { status, errorCode: "TRANSITION_UNCONFIRMED" } });
  await f.handle.drain();
  assert.equal(f.calls.some(([name]) => name === "drain"), false);
  assert.deepEqual(f.calls.at(-1), ["receipt", "unknown"]);
  await f.handle.close();
});

test("external outcome unknown is retained and never automatically retried", async () => {
  const f = fixture();
  f.store.settleProviderTerminalEffect = async (_, result) => { f.calls.push(["receipt", result.outcome]); };
  // Receipt failure happens after the switch/drain boundary; the second receipt
  // records unknown instead of asking for another Provider transition.
  let first = true;
  const settle = f.store.settleProviderTerminalEffect;
  f.store.settleProviderTerminalEffect = async (...args) => {
    if (first) { first = false; throw new Error("ACK unavailable"); }
    return settle(...args);
  };
  await f.handle.drain();
  assert.deepEqual(f.calls.at(-1), ["receipt", "unknown"]);
  assert.equal(f.calls.filter(([name]) => name === "switch").length, 1);
  await f.handle.close();
});

test("terminal recovery finishes all pages before admission, pause drains and close is final", async t => {
  const f = fixture({ autoStart: false });
  t.after(() => f.handle.close());
  let reads = 0, pages = 0;
  const release = Promise.withResolvers();
  const read = f.store.readPendingProviderTerminalEffects;
  f.store.recoverProviderTerminalEffects = async () => {
    if (++pages === 1) await release.promise;
    return { recovered: pages === 1 ? 100 : 0 };
  };
  f.store.readPendingProviderTerminalEffects = async () => { reads++; return read(); };
  const recovering = f.handle.recover();
  f.handle({ event: f.effect.event });
  assert.equal(reads, 0);
  release.resolve();
  await recovering;
  assert.equal(pages, 2);
  f.handle.start();
  f.handle.start();
  await f.handle.drain();
  assert.equal(reads, 1);
  await f.handle.pause();
  f.handle({ event: f.effect.event });
  assert.equal(reads, 1);
  await f.handle.recover();
  f.handle.start();
  await f.handle.drain();
  assert.equal(reads, 2);
  await f.handle.close();
  f.handle.start();
  await f.handle.drain();
  assert.equal(reads, 2);
  assert.equal(f.calls.filter(([name]) => name === "receipt").length, 1);
});

test("failed terminal recovery cannot claim new work", async t => {
  const f = fixture({ autoStart: false });
  t.after(() => f.handle.close());
  f.store.recoverProviderTerminalEffects = async () => { throw new Error("recovery fault"); };
  await assert.rejects(f.handle.recover(), /recovery fault/);
  f.handle({ event: f.effect.event });
  await f.handle.drain();
  assert.deepEqual(f.calls, []);
});
