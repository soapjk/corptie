import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRuntimeRegistryComposition } from "../src/agent-provider/bootstrap/providerRuntimeRegistryComposition.mjs";
import { createCodexEnvironmentRuntime } from "../src/agent-provider/bootstrap/codexEnvironmentRuntime.mjs";
import { createCodexSessionCreator } from "../src/adapters/codexSessionCreator.mjs";
import { createCollaborationProviderOptions } from "../src/adapters/collaborationProviderOptions.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { createEntitySessionLaunchers } from "../src/application/entitySessionLaunchers.mjs";
import { createProjectSessionStartupComposition } from "../src/application/projectSessionStartupComposition.mjs";

// Exercise the production capability list and launch path. A coordinator-only
// mock would miss an omitted capability or a discarded transport along the way.
test("Codex project creation claims one ACP connection and never passes it to the Store or Tool Host", async t => {
  const connections = [], calls = [], routes = [];
  const profile = { profileId: "first", mode: "isolated", home: "/profile" };
  const codexRuntime = createCodexEnvironmentRuntime({
    registry: { current: profile, registerCreatedThread: (owner, id) => routes.push([owner, id]) },
    prepare: async () => {}, environment: account => ({ CODEX_HOME: account.home }),
    connect: async options => {
      const connection = { options, closed: false, close() { connection.closed = true; },
        handshake: { agentCapabilities: { sessionCapabilities: { systemPrompt: {} } } },
        agent: { request: async (method, input) => {
          calls.push([method, input]);
          return method === "session/new" ? { sessionId: "thread", configOptions: [
            { id: "model", category: "model", currentValue: "chosen" },
            { id: "effort", category: "thought_level", currentValue: "high" }
          ] } : {};
        } } };
      connections.push(connection);
      return connection;
    }
  });
  t.after(() => codexRuntime.close());
  const creator = createCodexSessionCreator({ codexRuntime, collaborationCore: { getAgent: () => ({}) },
    codexAppServerSessionCapabilities: () => ({}) });
  const registry = createProviderRuntimeRegistryComposition(new Proxy({
    claudeProviderRuntime: { descriptor: { id: "claude-sdk", displayName: "Claude", transport: "acp" } },
    openClackyManager: {}, codexRuntime, prepareCodexProviderSessionInput: input => input,
    createCodexProviderSession: (input, context) => creator.create(input, null, context.runtimeWarmup)
  }, { get: (target, key) => target[key] ?? (() => assert.fail(String(key))) }));
  const { collaborationProviderRuntimeOptionsWithAgentContext } = createCollaborationProviderOptions({
    agentContextService: { buildAgentContext: async () => ({ instructions: "ready" }) }
  });
  let bound = 0;
  const sessionApplicationService = new SessionApplicationService({
    registry, resolveSessionReference: () => null,
    resolveCreationDefaults: (providerId, input) => ({ providerId, input: { ...input, model: "chosen", reasoningLevel: "high" } }),
    toolHostService: { prepareSession: async (_, context) => {
      assert.equal(Object.hasOwn(context, "runtimeWarmup"), false);
      return { actorId: "agent", providerAttachment: await collaborationProviderRuntimeOptionsWithAgentContext("agent") };
    } },
    bindCreatedSession: ({ input, context }) => {
      assert.equal(Object.hasOwn(input, "runtimeWarmup"), false);
      assert.equal(Object.hasOwn(context, "runtimeWarmup"), false);
      bound++;
    }
  });
  const { createProviderProjectSession } = createEntitySessionLaunchers({
    resolveSessionProviderId: id => id, createSessionThroughApplication: (...args) => sessionApplicationService.createSession(...args)
  });
  const { projectSessionStartupCoordinator } = createProjectSessionStartupComposition({
    store: {}, sessionApplicationService, agentProviderRegistry: registry, createProviderProjectSession
  });
  const port = projectSessionStartupCoordinator.providerProjectSessionPort;
  assert.equal(port.runtimeWarmupFor("claude-sdk"), null);
  const warm = port.runtimeWarmupFor("codex-app-server");
  const controller = new AbortController();
  registry.executionPolicy = { assertAllowed: () => { throw new Error("disabled"); } };
  await assert.rejects(warm({ cwd: "/work", signal: controller.signal }), /disabled/);
  assert.equal(connections.length, 0);
  registry.executionPolicy = null;
  const permissions = { sandbox: "read-only", approvalPolicy: "on-request" };
  const runtimeWarmup = warm({ cwd: "/work", ...permissions, signal: controller.signal });
  await runtimeWarmup;
  assert.equal(connections.length, 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(routes, []);
  const startupOperationId = "startup:codex-warmup";
  const session = await port.createSession({ permissions, workerSessionId: "session:one", assigneeAgentId: "agent", providerId: "codex-app-server",
    startupOperationId, runtimeWarmup, workspace: { canonicalWorktreePath: "/work" },
    sessionContext: { agent: { name: "Worker" }, task: { title: "Task", project_id: "project" } } });
  assert.equal(session.external.sandbox, permissions.sandbox);
  assert.equal(session.external.approvalPolicy, permissions.approvalPolicy);
  controller.abort();
  assert.deepEqual(routes, [[profile, "thread"]]);
  assert.equal(bound, 1);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].closed, false);
  assert.equal(connections[0].options.cwd, "/work");
  assert.equal(calls.filter(([method]) => method === "session/new").length, 1);
  assert.ok(!calls.some(([method]) => method === "session/prompt"));
});
