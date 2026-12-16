import test from "node:test";
import { createCodexSessionConfiguration } from "../src/adapters/codexSessionConfiguration.mjs";
import assert from "node:assert/strict";
import { createCodexSessionCreator } from "../src/adapters/codexSessionCreator.mjs";

function forkFixture({ lastTurn = { id: "cutoff" }, readError = null } = {}) {
  const calls = [];
  const creator = createCodexSessionCreator({
    collaborationCore: { getAgent: () => ({ agentId: "agent" }) },
    codexRuntime: {
      forkThread: async (id, options) => {
        calls.push(["fork", id, options]);
        return { thread: { id: "fork", cwd: "/target" } };
      },
      readLastThreadTurn: async id => {
        calls.push(["boundary", id]);
        if (readError) throw readError;
        return lastTurn;
      },
      clearThreadGoal: async id => calls.push(["clear-goal", id]),
      archiveThread: async id => calls.push(["archive", id]),
      startThread: async () => assert.fail("must fork the source, not start an empty thread")
    },
    resolvedNewCodexRuntimeConfig: async () => ({ model: "model" }),
    collaborationThreadOptionsWithAgentContext: async () => ({}),
    codexAppServerSessionCapabilities: () => ({})
  });
  const create = () => creator.create({ title: "Branch", cwd: "/target", toolHost: { actorId: "agent" } }, {
    reference: { providerSessionId: "source" }, point: { turnId: "cutoff", itemId: "message" }
  });
  return { calls, create };
}

test("message fork excludes returned history and validates its exact cutoff before publishing", async () => {
  const f = forkFixture();
  const session = await f.create();
  assert.equal(session.id, "codex:fork");
  assert.deepEqual(f.calls.map(call => call[0]), ["fork", "clear-goal"]);
  assert.equal(f.calls[0][1], "source");
  assert.equal(f.calls[0][2].lastTurnId, "cutoff");
  assert.equal(f.calls[0][2].forkMessageId, "message");
  assert.equal(f.calls[0][2].deferGoalContinuation, true);
  assert.equal(f.calls[1][1], "fork");
});

test("fork timeout keeps unknown disposition and explains that remote creation may still finish", async () => {
  let calls = 0;
  const error = Object.assign(new Error("RPC timeout"), {
    code: "PROVIDER_RPC_TIMEOUT", remoteDisposition: "unknown", timeoutMs: 60_000, safeToRetry: false
  });
  const creator = createCodexSessionCreator({
    collaborationCore: { getAgent: () => ({ agentId: "agent" }) },
    codexRuntime: { forkThread: async () => { calls++; throw error; } },
    resolvedNewCodexRuntimeConfig: async () => ({}),
    collaborationThreadOptionsWithAgentContext: async () => ({}),
  });
  await assert.rejects(creator.create({ cwd: "/target", toolHost: { actorId: "agent" } }, {
    reference: { providerSessionId: "source" }, point: { turnId: "cutoff", itemId: "message" }
  }), failure => {
    assert.equal(failure, error);
    assert.match(failure.message, /60 秒/);
    assert.match(failure.message, /远端结果尚未确认/);
    assert.equal(failure.safeToRetry, false);
    return true;
  });
  assert.equal(calls, 1);
});

test("creation requires an existing Agent before starting a native thread", async () => {
  const creator = createCodexSessionCreator({
    collaborationCore: { getAgent: () => null },
    codexRuntime: { startThread: () => assert.fail("must not create") }
  });
  await assert.rejects(creator.create({}), { code: "AGENT_REQUIRED" });
  await assert.rejects(creator.create({ toolHost: { actorId: "missing" } }), { code: "AGENT_NOT_FOUND" });
});

test("a fork with the wrong workspace is archived before reporting failure", async () => {
  const calls = [];
  const creator = createCodexSessionCreator({
    collaborationCore: { getAgent: () => ({ agentId: "agent" }) },
    codexRuntime: {
      forkThread: async (id, options) => {
        calls.push(["fork", id, options.lastTurnId]);
        return { thread: { id: "fork", cwd: "/wrong" } };
      },
      archiveThread: async id => calls.push(["archive", id]),
      clearThreadGoal: () => assert.fail("workspace must be validated first")
    },
    resolvedNewCodexRuntimeConfig: async () => ({}),
    collaborationThreadOptionsWithAgentContext: async () => ({}),
  });
  await assert.rejects(creator.create(
    { cwd: "/target", toolHost: { actorId: "agent" } },
    { reference: { providerSessionId: "source" }, point: { turnId: "cutoff", itemId: "message" } }
  ), { code: "FORK_CWD_MISMATCH" });
  assert.deepEqual(calls, [["fork", "source", "cutoff"], ["archive", "fork"]]);
});


test("explicit selection reaches thread creation directly and only a failed create refreshes discovery", async () => {
  const attempts = [], refreshes = [];
  const failure = new Error("unsupported model");
  const timeout = new Error("provider request timed out");
  const creator = createCodexSessionCreator({
    collaborationCore: { getAgent: () => ({}) },
    codexRuntime: { startThread: async options => {
      attempts.push(options);
      if (attempts.length === 2) throw failure;
      if (attempts.length === 3) throw timeout;
      return { thread: { id: "explicit" } };
    } },
    resolvedNewCodexRuntimeConfig: () => assert.fail("explicit selection cannot wait for discovery"),
    loadCodexModels: async options => { refreshes.push(options); throw new Error("catalog unavailable"); },
    codexAppServerSessionCapabilities: () => ({})
  });
  const input = { model: "chosen", reasoningLevel: "medium", serviceTier: "priority", toolHost: {
    actorId: "agent", providerAttachment: { config: { keep: true } }
  } };
  await creator.create(input);
  assert.equal(attempts[0].model, "chosen");
  assert.equal(attempts[0].serviceTier, "priority");
  assert.deepEqual(attempts[0].config, { keep: true, model_reasoning_effort: "medium" });
  assert.deepEqual(refreshes, []);
  await assert.rejects(creator.create(input), error => error === failure);
  assert.deepEqual(refreshes, [{ refresh: true }]);
  assert.equal(attempts.length, 2);
  await assert.rejects(creator.create(input), error => error === timeout);
  assert.equal(refreshes.length, 1);
});

test("partial and default settings resolve locally, including simultaneous cold creations", async () => {
  let reads = 0;
  const defaults = {};
  const configuration = createCodexSessionConfiguration({
    store: { settings: () => ({ newSessionDefaults: defaults }) },
    loadCodexModels: () => assert.fail("creation must not discover models"),
    readDefaultConfig: async () => { reads++; return { model: "local", reasoningLevel: "low" }; }
  });
  const results = await Promise.all([{}, {model: "selected"}, {reasoningLevel: "high"}]
    .map(input => configuration.resolvedNewCodexRuntimeConfig(input)));
  assert.deepEqual(results, [
    {model: "local", reasoningLevel: "low"}, {model: "selected", reasoningLevel: "low"},
    {model: "local", reasoningLevel: "high"}
  ]);
  defaults.codexModel = "product";
  defaults.codexReasoningLevel = "medium";
  assert.deepEqual(await configuration.resolvedNewCodexRuntimeConfig(), { model: "product", reasoningLevel: "medium" });
  assert.equal(reads, 3);
});
