import { readStartupGateway, revokeStartupGateway } from "../src/application/startupGatewayAttachment.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createProjectSessionStartupComposition } from "../src/application/projectSessionStartupComposition.mjs";

function fixture(provider = {}) {
  const calls = [];
  const session = { id: "session:1", external: { cwd: "/workspace" } };
  const store = {
    dataRoot: "/unused",
    getAgent: (id) => ({ id, name: "Worker" }),
    getSession: () => session,
    getLogicalSessionByLegacySessionId: () => ({
      logicalSessionId: "logical:1", activeBinding: {
        bindingId: "binding:1", providerSessionId: "native:1", boundCwd: "/workspace"
      }
    }),
    getSessionToolCatalogMaterialization: () => ({
      status: "applied", providerReceipt: { providerDefinitionsHash: "tool-proof" }
    }),
    getGitWorktree: () => null
  };
  const options = {
    store, projectService: { getTask: () => ({ id: "task:1", title: "Task", project_id: "project:1" }) },
    agentProviderRegistry: { get: () => provider },
    sessionApplicationService: {
      resumeSession: async (...args) => calls.push(["resume", ...args]),
      deleteSession: async (...args) => calls.push(["delete", ...args])
    },
    forkContextForTask: async (id) => ({ taskId: id }),
    prepareConversationForkWorkspace: async () => {},
    ensureTaskWorkspace: async () => {},
    createProviderProjectSession: async (input) => { calls.push(["create", input]); return session; },
    requiredWorkspaceInstructionSources: async () => ["workspace"],
    knownGlobalInstructionSources: async () => ["global"],
    admitReliableSessionMessage: async (...args) => calls.push(["admit", ...args]),
    projectApplicationService: {}, gitWorkspaces: {}, projectCodeApplicationService: {},
    resolveSessionProviderId: (id) => id, emitEvent: () => {}
  };
  const composition = createProjectSessionStartupComposition(options);
  return {
    ...composition, store, session, calls,
    port: composition.projectSessionStartupCoordinator.providerProjectSessionPort
  };
}

test("startup creation uses the assigned Agent and defers both initial dispatch and Tool finalization", async () => {
  const f = fixture();
  await f.port.createSession({
    taskId: "task:1", assigneeAgentId: "agent:1", providerId: "test",
    workspace: { canonicalExecutionPath: "/execution", canonicalWorktreePath: "/worktree" }
  });
  const input = f.calls[0][1];
  assert.equal(input.assigneeAgentId, "agent:1");
  assert.equal(input.workingDirectory, "/execution");
  assert.equal(input.deferInitialPromptUntilBound, true);
  assert.equal(input.deferToolHostFinalization, true);
  assert.deepEqual(input.forkSource, { taskId: "task:1" });
  assert.equal(f.calls.some(([kind]) => kind === "admit"), false);
});

test("activation returns exact workspace, Tool and instruction proofs without sending an initial Turn", async () => {
  const f = fixture();
  const proof = await f.port.activateSession({
    session: f.session, taskId: "task:1", assigneeAgentId: "agent:1",
    workingDirectory: "/workspace", dispatchInitialTurn: false
  });
  assert.deepEqual(proof, {
    providerResourceId: "native:1", canonicalWorkingDirectory: "/workspace",
    toolContractHash: null,
    instructionSourcesHash: createHash("sha256").update(JSON.stringify(["global", "workspace"])).digest("hex")
  });
  assert.deepEqual(f.calls, []);
});

test("activation durably admits one deterministic custom initial Turn before returning proofs", async () => {
  const f = fixture();
  const proof = await f.port.activateSession({
    session: f.session,
    taskId: "task:1",
    assigneeAgentId: "agent:1",
    workingDirectory: "/workspace",
    startupOperationId: "startup:one",
    dispatchInitialTurn: true,
    initialPrompt: "Resolve the preserved conflict."
  });
  assert.equal(proof.providerResourceId, "native:1");
  assert.deepEqual(f.calls.map(([kind]) => kind), ["admit"]);
  assert.equal(f.calls[0][2], "Resolve the preserved conflict.");
  const identity = createHash("sha256").update("startup:one").digest("hex").slice(0, 32);
  assert.equal(f.calls[0][3].messageId, `startup-initial:${identity}`);
  assert.equal(f.calls[0][3].deliveryId, `delivery:startup-initial:${identity}`);
});

test("initial Turn admission succeeds with no Tool receipt", async () => {
  const f = fixture();
  f.store.getSessionToolCatalogMaterialization = () => null;
  const proof = await f.port.activateSession({ session: f.session, taskId: "task:1",
    workingDirectory: "/workspace", dispatchInitialTurn: true });
  assert.equal(proof.toolContractHash, null);
  assert.deepEqual(f.calls.map(([kind]) => kind), ["admit"]);
});

test("both execution strategies share one Provider port and one application authorization owner", () => {
  const f = fixture();
  assert.equal(f.projectSessionStartApplicationService.coordinator, f.projectSessionStartupCoordinator);
  assert.equal(f.projectSessionStartApplicationService.managedSandboxCoordinator.providerProjectSessionPort, f.port);
});

test("compensation refuses to remove a Worktree whose inventory identity is missing", async () => {
  const f = fixture();
  const result = await f.projectSessionStartupCoordinator.compensateWorktree({
    operation: {}, allocation: { worktreeId: "missing", repositoryId: "repository:1" }
  });
  assert.deepEqual(result, { manualRequired: true, removed: false });
  assert.deepEqual(f.calls, []);
});

test("ready exchanges only the active binding and refreshes the original session after expiry", async () => {
  const f = fixture({ probeToolSchemaCapabilities: () => ({ generatedMcpRefresh: true, capabilityRevision: "test" }) });
  const startupOperationId = "op:handoff";
  const args = { startupOperationId, session: f.session, providerBindingId: "binding:1", taskId: "task:1" };
  try {
    await f.port.createSession({ ...args, assigneeAgentId: "agent:1", providerId: "test",
      workspace: { canonicalExecutionPath: "/workspace" } });
    const ticket = f.calls[0][1].startupGatewayTicket;
    assert.ok(ticket);
    await assert.rejects(f.port.sessionReady({ ...args, providerBindingId: "startup-binding:1" }),
      { code: "STARTUP_GATEWAY_ROUTE_CHANGED" });
    assert.equal(readStartupGateway(ticket), null);
    await f.port.sessionReady(args);
    const route = readStartupGateway(ticket);
    assert.deepEqual(route, { sessionId: f.session.id, providerBindingId: "binding:1" });
    await f.port.sessionReady(args);
    assert.equal(readStartupGateway(ticket), route);
    revokeStartupGateway(startupOperationId, ticket);
    await f.port.sessionReady(args);
    assert.deepEqual(f.calls.map(([kind]) => kind), ["create", "resume"]);
    assert.equal(f.calls[1][1], f.session.id);
  } finally { revokeStartupGateway(startupOperationId); }
});
