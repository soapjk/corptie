import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createProjectSessionStartupComposition } from "../src/application/projectSessionStartupComposition.mjs";

function fixture(provider = {}) {
  const calls = [];
  const session = { id: "session:1", logicalSessionId: "session:1", workerSessionId: "session:1",
    agentId: "agent:1", sessionKind: "worker", external: { cwd: "/workspace" } };
  const store = {
    dataRoot: "/unused",
    getAgent: (id) => ({ id, name: "Worker" }),
    getSession: () => session,
    getLogicalSessionByLegacySessionId: () => ({
      logicalSessionId: session.logicalSessionId, legacySessionId: session.id, routingVersion: 1, activeBinding: {
        state: "active", routingVersion: 1,
        providerId: "test", bindingId: "binding:1", providerSessionId: "native:1", boundCwd: "/workspace"
      }
    }),
    getSessionToolCatalogMaterialization: () => ({
      status: "applied", providerReceipt: { providerDefinitionsHash: "tool-proof" }
    }),
    getGitWorktree: () => null
  };
  const options = {
    store, projectService: { getWorkerSession: () => ({ id: "session:1", title: "Task", project_id: "project:1" }) },
    agentProviderRegistry: { get: () => provider },
    sessionApplicationService: {
      resumeSession: async (...args) => calls.push(["resume", ...args]),
      deleteSession: async (...args) => calls.push(["delete", ...args])
    },
    forkContextForWorkerSession: async id => {
      assert.equal(id, session.workerSessionId);
      return { reference: { logicalSessionId: "session:history", providerId: "test" },
        session: { id: "session:source", agentId: "agent:1", projectId: "project:1" } };
    },
    prepareConversationForkWorkspace: async () => {},
    ensureWorkerSessionWorkspace: async () => {},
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
    reservedSessionId: "session:1", idempotencyKey: "fork:request-123", dispatchInitialTurn: false,
    workerSessionId: "session:1", assigneeAgentId: "agent:1", providerId: "test",
    workspace: { canonicalExecutionPath: "/execution", canonicalWorktreePath: "/worktree" }
  });
  const input = f.calls[0][1];
  assert.equal(input.assigneeAgentId, "agent:1");
  assert.equal(input.workingDirectory, "/execution");
  assert.equal(input.deferInitialPromptUntilBound, true);
  assert.equal(input.deferToolHostFinalization, true);
  assert.equal(input.workerSessionId, "session:1");
  assert.equal(input.reservedSessionId, input.workerSessionId);
  assert.equal(input.forkSource.reference.logicalSessionId, "session:history");
  assert.equal(input.parentWorkerSessionId, undefined);
  assert.deepEqual(input.runtimeWorkspaceRoots, ["/worktree"]);
  assert.equal(f.calls.some(([kind]) => kind === "admit"), false);
});

test("activation returns exact workspace, Tool and instruction proofs without sending an initial Turn", async () => {
  const f = fixture();
  const proof = await f.port.activateSession({
    session: f.session, workerSessionId: "session:1", assigneeAgentId: "agent:1",
    workingDirectory: "/workspace", dispatchInitialTurn: false
  });
  assert.deepEqual(proof, {
    providerResourceId: "native:1", canonicalWorkingDirectory: "/workspace",
    toolContractHash: null,
    instructionSourcesHash: createHash("sha256").update(JSON.stringify(["global", "workspace"])).digest("hex")
  });
  assert.deepEqual(f.calls, []);
});

test("activation and tool attachment reject another worker even at the same path and binding ID", async () => {
  const f = fixture();
  const args = { session: f.session, workerSessionId: "session:other", workingDirectory: "/workspace",
    dispatchInitialTurn: true, providerBindingId: "binding:1", startupOperationId: "startup:wrong" };
  await assert.rejects(f.port.activateSession(args), { code: "START_PROVIDER_BINDING_FAILED" });
  await assert.rejects(f.port.activateSession({ ...args, activationProof: { providerResourceId: "native:1" } }),
    { code: "START_PROVIDER_BINDING_FAILED" });
  await assert.rejects(f.port.sessionReady(args), { code: "STARTUP_GATEWAY_ROUTE_CHANGED" });
  assert.deepEqual(f.calls, []);
});

test("activation durably admits one deterministic custom initial Turn before returning proofs", async () => {
  const f = fixture();
  const proof = await f.port.activateSession({
    session: f.session,
    workerSessionId: "session:1",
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
  const proof = await f.port.activateSession({ session: f.session, workerSessionId: "session:1",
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

test("ready validates the committed route and needs no exchange or refresh on fixed gateways", async () => {
  const f = fixture({ descriptor: { metadata: { toolSchemaCapabilities: { restrictedGateway: true } } } });
  const args = { startupOperationId: "op:handoff", session: f.session, providerBindingId: "binding:1", workerSessionId: "session:1" };
  await f.port.createSession({ ...args, reservedSessionId: "session:1", assigneeAgentId: "agent:1", providerId: "test",
    permissions: { sandbox: "read-only", approvalPolicy: "on-request" },
    workspace: { canonicalExecutionPath: "/workspace", canonicalWorktreePath: "/workspace" } });
  assert.equal(f.calls[0][1].sandbox, "read-only");
  assert.equal(f.calls[0][1].approvalPolicy, "on-request");
  assert.equal(f.calls[0][1].startupGatewayTicket, undefined);
  await assert.rejects(f.port.sessionReady({ ...args, providerBindingId: "other" }),
    { code: "STARTUP_GATEWAY_ROUTE_CHANGED" });
  await f.port.sessionReady(args);
  await f.port.sessionReady(args);
  assert.deepEqual(f.calls.map(([kind]) => kind), ["create"]);
});
