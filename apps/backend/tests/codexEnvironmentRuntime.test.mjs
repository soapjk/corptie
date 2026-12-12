import test from "node:test";
import assert from "node:assert/strict";
import { createCodexEnvironmentRuntime } from "../src/agent-provider/bootstrap/codexEnvironmentRuntime.mjs";

test("idle shared environment stays warm and capacity pressure never evicts it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const profile = { profileId: "shared", mode: "native" };
  let created = 0, closed = 0, preparations = 0;
  const runtime = createCodexEnvironmentRuntime({
    registry: { current: profile, forThread: () => profile }, maxEnvironments: 1,
    environment: () => ({}), instructions: async () => "", prepare: async () => { preparations++; },
    createRuntime: () => {
      created++;
      return { client: { transport: { process: {}, initialized: true, pending: new Map() },
        freshThreadIds: new Set(), serverRequestsByThread: new Map(),
        threadResumePromises: new Map(), recoveryStabilizationThreads: new Map() },
        close: async () => { closed++; }, ensureThreadResumed: async () => ({ ready: true }) };
    }
  });
  t.after(() => runtime.close());
  await runtime.ensureThreadResumed("first", { cwd: "/workspace" });
  const epoch = runtime.readinessRuntimeEpoch("first");
  t.mock.timers.tick(30 * 60_000);
  assert.equal(closed, 0);
  assert.equal(runtime.readinessRuntimeEpoch("first"), epoch);
  await runtime.ensureThreadResumed("second", { cwd: "/workspace" });
  assert.equal(created, 1);
  assert.equal(preparations, 1);
  assert.throws(() => runtime.runtimeFor({ profileId: "other", mode: "native" }), {
    code: "PROVIDER_ENVIRONMENT_LIMIT"
  });
  assert.equal(closed, 0);
  assert.equal(runtime.readinessRuntimeEpoch("first"), epoch);
  await runtime.close();
  assert.equal(closed, 1);
});

test("read-only resume proof follows exact thread environment without spawning or preparing a cold runtime", async t => {
  const profile = { profileId: "native", mode: "native" };
  let created = 0, preparations = 0;
  const attachments = [];
  const runtime = createCodexEnvironmentRuntime({ registry: { current: profile, forThread: () => profile },
    environment: () => ({}), prepare: async () => { preparations++; },
    instructions: async () => "scoped instructions",
    createRuntime: () => {
      created++;
      return { client: { transport: { process: {}, initialized: true } }, close: async () => {},
        ensureThreadResumed: async (_id, input) => { attachments.push(input); return {}; },
        inspectThreadResume: async (_id, input) => { attachments.push(input); return { ready: true }; } };
    } });
  t.after(() => runtime.close());
  const coldEpoch = runtime.readinessRuntimeEpoch("thread");
  assert.equal((await runtime.inspectThreadResume("thread", {})).ready, false);
  assert.equal((await runtime.inspectThreadResume("thread", {})).canRetryVerification, true);
  assert.equal(created, 0);
  assert.equal(preparations, 0);
  await runtime.ensureThreadResumed("thread", { cwd: "/workspace" });
  const epoch = runtime.readinessRuntimeEpoch("thread");
  assert.notEqual(epoch, coldEpoch);
  const proof = await runtime.inspectThreadResume("thread", { cwd: "/workspace" });
  assert.equal(proof.ready, true);
  assert.equal(proof.runtimeEpoch, epoch);
  assert.deepEqual(attachments[0], attachments[1]);
  assert.equal(created, 1);
  assert.equal(preparations, 1);
  await runtime.close();
  assert.notEqual(runtime.readinessRuntimeEpoch("thread"), epoch);
  assert.equal((await runtime.inspectThreadResume("thread")).ready, false);
  assert.equal(created, 1);
});

test("executable transition blocks new work and rejects every busy runtime state", async t => {
  const profile = { profileId: "native", mode: "native" };
  const client = { freshThreadIds: new Set(), transport: { pending: new Map() },
    serverRequestsByThread: new Map(), threadResumePromises: new Map(), recoveryStabilizationThreads: new Set() };
  let notify;
  const runtime = createCodexEnvironmentRuntime({ registry: { current: profile },
    environment: () => ({}), prepare: async () => {}, instructions: async () => "",
    createRuntime: options => { notify = options.onNotification; return { client, close: async () => {} }; } });
  t.after(() => runtime.close());
  runtime.runtimeFor(profile);
  for (const pending of [client.freshThreadIds, client.transport.pending, client.serverRequestsByThread,
    client.threadResumePromises, client.recoveryStabilizationThreads]) {
    if (pending instanceof Map) pending.set("busy", {}); else pending.add("busy");
    await assert.rejects(runtime.withExecutableTransition(async () => assert.fail("must not switch")), /正在执行/);
    pending.clear();
  }
  notify({ method: "turn/started", params: { turn: { id: "turn" } } });
  assert.throws(() => runtime.assertExecutableChangeAllowed(), /正在执行/);
  notify({ method: "turn/completed", params: { turn: { id: "turn" } } });
  await runtime.withExecutableTransition(async () => {
    assert.throws(() => runtime.runtimeFor(profile), { code: "PROVIDER_BUSY" });
    await assert.rejects(runtime.startThread({}), { code: "PROVIDER_BUSY" });
  });
  runtime.assertExecutableChangeAllowed();
  await assert.rejects(runtime.withExecutableTransition(async () => { throw new Error("rollback"); }), /rollback/);
  runtime.assertExecutableChangeAllowed();
});

function fixture(options = {}) {
  const isolated = { profileId: "old", mode: "isolated", home: "/old" };
  const native = { profileId: "new", mode: "native", home: "/native" };
  const threads = new Map(); const calls = []; const prepared = []; const clients = [];
  const registry = { current: isolated, forThread: id => threads.get(id) ?? isolated,
    registerCreatedThread(profile, threadId) { return this.register(profile, { threadId }); },
    register: async (profile, { threadId }) => threads.set(threadId, profile) };
  let sequence = 0;
  const runtime = createCodexEnvironmentRuntime({ registry,
    environment: profile => ({ CODEX_HOME: profile.home }),
    prepare: async profile => { prepared.push(profile.profileId); },
    instructions: async () => "Corptie scoped instructions", ...options,
    createRuntime: config => {
      clients.push(config);
      const fingerprints = new Map();
      return new Proxy({ client: { threadResumeFingerprints: fingerprints }, notifications: [], close: async () => {} }, { get(target, method) {
        if (method in target) return target[method];
        return async (...args) => {
          calls.push({ method, home: config.env().CODEX_HOME, storage: config.storageEnvironment().CODEX_HOME, args });
          if (method === "resumeThread") fingerprints.set(args[0], true);
          if (["startThread", "forkThread"].includes(method)) {
            const id = `thread-${++sequence}`;
            fingerprints.set(id, true);
            return { thread: { id } };
          }
          return { ok: true };
        };
      } });
    }
  });
  return { runtime, registry, isolated, native, calls, prepared, clients, threads };
}

test("start, resume, turn, fork and approvals route through persisted Home", async t => {
  const f = fixture(); t.after(() => f.runtime.close());
  const old = await f.runtime.startThread({ developerInstructions: "original" });
  f.registry.current = f.native;
  const current = await f.runtime.startThread({ developerInstructions: "original" });
  await f.runtime.resumeThread(old.thread.id, {});
  await f.runtime.startTurn(old.thread.id, "old-message", {});
  await f.runtime.respondToApproval(current.thread.id, {});
  const fork = await f.runtime.forkThread(old.thread.id, {});
  await f.runtime.startTurn(fork.thread.id, "fork", {});
  assert.deepEqual(f.calls.map(call => call.storage), ["/old", "/native", "/old", "/old", "/native", "/old", "/old"]);
  assert.deepEqual(f.calls.map(call => call.home), ["/old", "/native", "/native", "/native", "/native", "/native", "/native"]);
  assert.equal(f.calls[0].args[0].developerInstructions, "original");
  assert.equal(f.calls[1].args[0].developerInstructions, "Corptie scoped instructions\n\noriginal");
  assert.deepEqual(f.prepared, ["old", "new"]);
});

test("native resume receives scoped instructions without overwriting user Home", async t => {
  const f = fixture(); t.after(() => f.runtime.close()); f.registry.current = f.native;
  const { thread } = await f.runtime.startThread({});
  await f.runtime.ensureThreadResumed(thread.id, { developerInstructions: "tool-host" });
  assert.equal(f.calls.at(-1).args[1].developerInstructions, "Corptie scoped instructions\n\ntool-host");
  assert.equal(f.clients.length, 1);
});

test("fork boundary inspection follows the fork's persisted environment after a profile switch", async t => {
  const f = fixture();
  t.after(() => f.runtime.close());
  const source = await f.runtime.startThread({});
  f.registry.current = f.native;
  const fork = await f.runtime.forkThread(source.thread.id, { excludeTurns: true });
  await f.runtime.readLastThreadTurn(fork.thread.id);
  assert.equal(f.calls.at(-1).method, "readLastThreadTurn");
  assert.deepEqual(f.calls.at(-1).args, [fork.thread.id]);
  assert.equal(f.calls.at(-1).home, "/native");
  assert.equal(f.calls.at(-1).storage, "/old");
});

test("no-tools background operations do not inherit Corptie tool instructions", async t => {
  const f = fixture(); t.after(() => f.runtime.close()); f.registry.current = f.native;
  await f.runtime.runEphemeralPrompt({ executionPolicy: "no-tools", developerInstructions: "transform only" });
  assert.equal(f.calls[0].args[0].developerInstructions, "transform only");
});

test("bounded pool refuses another environment without closing active threads", async t => {
  const f = fixture({ maxEnvironments: 1 }); t.after(() => f.runtime.close());
  await f.runtime.startThread({}); f.registry.current = f.native;
  await assert.rejects(f.runtime.startThread({}), { code: "PROVIDER_ENVIRONMENT_LIMIT" });
  assert.equal(f.clients.length, 1);
});

test("clear, recovery and handoff replacements retain their source environment", async t => {
  const f = fixture({ resolveSourceThread: input => input.dynamicToolMetadata?.sourceThread });
  t.after(() => f.runtime.close());
  const original = await f.runtime.startThread({});
  f.registry.current = f.native;
  const clear = await f.runtime.startThread({ sourceThreadId: original.thread.id });
  const recovery = await f.runtime.startThread({ dynamicToolMetadata: { sourceThread: original.thread.id } });
  await f.runtime.readAccountRateLimits(original.thread.id);
  assert.equal(f.threads.get(clear.thread.id).mode, "isolated");
  assert.equal(f.threads.get(recovery.thread.id).mode, "isolated");
  assert.deepEqual(f.calls.map(call => call.home), ["/old", "/native", "/native", "/native"]);
});

test("binding persistence failure never publishes the new provider thread", async t => {
  const f = fixture(); t.after(() => f.runtime.close());
  f.registry.register = async () => { throw new Error("disk full"); };
  await assert.rejects(f.runtime.startThread({}), /disk full/);
  assert.equal(f.calls.at(-1).method, "archiveThread");
});

test("switches execution credentials without changing storage or thread ID, after active work settles", async t => {
  const storage = { profileId: "A", mode: "isolated", home: "/original-storage" };
  const selected = { profileId: "B", mode: "isolated", home: "/other-account" };
  const registry = { current: storage, forThread: () => storage };
  const actions = [];
  const processes = [];
  const runtime = createCodexEnvironmentRuntime({ registry,
    environment: profile => ({ CODEX_HOME: profile.home }), prepare: async () => {}, instructions: async () => "",
    createRuntime: config => {
      const fingerprints = new Map();
      processes.push(config);
      return {
        client: { threadResumeFingerprints: fingerprints },
        close: async () => actions.push("closed"),
        ensureThreadResumed: async id => {
          const auth = { execution: config.env().CODEX_HOME, history: config.storageEnvironment().CODEX_HOME };
          actions.push({ ...auth, id });
          fingerprints.set(id, true);
          return { thread: { id } };
        },
        startTurn: async id => ({ threadId: id, execution: config.env().CODEX_HOME })
      };
    }
  });
  t.after(() => runtime.close());
  await runtime.ensureThreadResumed("original");
  const aEpoch = runtime.readinessRuntimeEpoch("original");
  processes[0].onNotification({ method: "turn/started", params: { turn: { id: "running" } } });
  registry.current = selected;
  assert.notEqual(runtime.readinessRuntimeEpoch("original"), aEpoch);
  await assert.rejects(runtime.ensureThreadResumed("original"), { code: "CODEX_ACCOUNT_SWITCH_BUSY" });
  assert.equal(processes.length, 1);
  processes[0].onNotification({ method: "turn/completed", params: { turn: { id: "running" } } });
  assert.equal((await runtime.accountSwitchReadiness("original"))?.reasonCode, "CODEX_ACCOUNT_RESUME_REQUIRED");
  const resumed = await runtime.ensureThreadResumed("original");
  assert.equal(resumed.thread.id, "original");
  assert.deepEqual(actions, [
    { execution: storage.home, history: storage.home, id: "original" },
    "closed",
    { execution: selected.home, history: storage.home, id: "original" }
  ]);
  assert.equal(await runtime.accountSwitchReadiness("original"), null);
  assert.deepEqual(await runtime.startTurn("original"), { threadId: "original", execution: selected.home });
  registry.current = storage;
  await runtime.ensureThreadResumed("original");
  assert.equal(processes.length, 3);
  assert.deepEqual(await runtime.startTurn("original"), { threadId: "original", execution: storage.home });
  assert.equal(registry.forThread("original"), storage);
});

test("a missing native thread reaches unified recovery with its original error and storage owner", async t => {
  const native = { profileId: "native", mode: "native", home: "/native" };
  const selected = { profileId: "B", mode: "isolated", home: "/B" };
  const missing = Object.assign(new Error("Session not found"), { code: "PROVIDER_SESSION_UNAVAILABLE" });
  const registry = { current: selected, forThread: () => native };
  const prepared = [];
  const runtime = createCodexEnvironmentRuntime({ registry,
    prepare: async profile => prepared.push(profile.home), environment: profile => ({ CODEX_HOME: profile.home }),
    createRuntime: options => ({
      client: {}, close: async () => {}, ensureThreadResumed: async () => {
        assert.equal(options.env().CODEX_HOME, selected.home);
        assert.deepEqual(options.storageEnvironment(), { CODEX_HOME: native.home });
        throw missing;
      }
    }) });
  t.after(() => runtime.close());
  await assert.rejects(runtime.ensureThreadResumed("original"), error => error === missing);
  assert.deepEqual(prepared, [selected.home]);
  assert.equal(registry.forThread("original"), native);
});

test("a stalled shared transition times out and releases the queue for other sessions", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const profile = { profileId: "shared", mode: "native" };
  let blockReady = true;
  let resumeCount = 0;
  const runtime = createCodexEnvironmentRuntime({
    registry: { current: profile, forThread: () => profile }, maxEnvironments: 1,
    environment: () => ({}), instructions: async () => "", prepare: async () => {},
    assertProfileReady: () => blockReady ? new Promise(() => {}) : Promise.resolve(),
    createRuntime: () => ({
      client: { transport: { process: {}, initialized: true, pending: new Map() },
        freshThreadIds: new Set(), serverRequestsByThread: new Map(),
        threadResumePromises: new Map(), recoveryStabilizationThreads: new Map() },
      close: async () => {}, ensureThreadResumed: async () => { resumeCount++; return { ready: true }; }
    })
  });
  t.after(() => runtime.close());
  const blocked = runtime.ensureThreadResumed("blocked", { cwd: "/workspace" });
  const queued = runtime.ensureThreadResumed("queued", { cwd: "/workspace" });
  t.mock.timers.tick(60_000);
  await assert.rejects(blocked, error => error.code === "CODEX_EXECUTION_RUNTIME_ACQUIRE_TIMEOUT"
    && error.dispatchState === "not_dispatched");
  blockReady = false;
  t.mock.timers.tick(1);
  await assert.rejects(queued, error => error.code === "CODEX_EXECUTION_RUNTIME_ACQUIRE_TIMEOUT"
    && error.dispatchState === "not_dispatched");
  assert.equal(resumeCount, 0);
});

test("deletion inspection uses only an already attached thread environment", async t => {
  const f = fixture(); t.after(() => f.runtime.close());
  const options = { path: "/work", release: false };
  assert.deepEqual(await f.runtime.worktreeProcesses("missing", options), []);
  assert.equal(f.clients.length, 0);
  const old = await f.runtime.startThread({});
  f.registry.current = f.native;
  await f.runtime.worktreeProcesses(old.thread.id, options);
  assert.equal(f.calls.at(-1).method, "worktreeProcesses");
  assert.equal(f.calls.at(-1).storage, "/old");
  assert.equal(f.clients.length, 1);
});

test("next-turn settings are forwarded through the account runtime proxy", async t => {
  const profile = { profileId: "shared", mode: "native" };
  let received;
  const runtime = createCodexEnvironmentRuntime({
    registry: { current: profile, forThread: () => profile },
    environment: () => ({}), prepare: async () => {}, instructions: async () => "",
    createRuntime: () => ({ configureNextTurn: (...args) => { received = args; }, close: async () => {} })
  });
  t.after(() => runtime.close());
  const settings = { model: "selected-model" };
  const prepare = async () => {};
  await runtime.configureNextTurn("thread", settings, "idle", prepare);
  assert.deepEqual(received, ["thread", settings, "idle", prepare]);
});
