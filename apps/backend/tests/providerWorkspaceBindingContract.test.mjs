import assert from "node:assert/strict";
import test from "node:test";

import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import {
  ProviderWorkspaceBindingService,
  persistedProviderWorkspaceProof
} from "../src/agent-provider/providerWorkspaceBindingService.mjs";
import { startupContextHash } from "../src/application/projectSessionStartupCoordinator.mjs";
import { createCodexAcpProvider } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createOpenClackyProvider } from "../src/agent-provider/providers/openClackyProvider.mjs";
import { ProviderProjectSessionPort } from "../src/agent-provider/providerProjectSessionPort.mjs";

const binding = Object.freeze({
  logicalSessionId: "session:one",
  providerBindingId: "startup-binding:one",
  bindingGeneration: 1,
  workingDirectory: "/Volumes/T9/worktrees/one",
  trustedContextHash: "c".repeat(64),
  idempotencyKey: "bind:one"
});

function operations(providerResourceId) {
  const makeProof = (input) => ({
    providerBindingId: input.providerBindingId,
    bindingGeneration: input.bindingGeneration,
    providerResourceId,
    canonicalWorkingDirectory: input.workingDirectory,
    trustedContextHash: input.trustedContextHash,
    acceptedAt: "2026-08-30T00:00:00.000Z"
  });
  return { bindWorkspace: makeProof, inspectWorkspaceBinding: makeProof };
}

test("Codex, Claude, and OpenClacky advertise and implement one workspace.bind contract", async () => {
  const codexOps = operations("codex:resource");
  const claudeOps = operations("claude:resource");
  const openOps = operations("openclacky:resource");
  const codex = createCodexAcpProvider({ ...codexOps, createSession() {} }, {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND]
  });
  const claude = createClaudeAcpProvider({}, claudeOps);
  const openclacky = createOpenClackyProvider({}, openOps);
  const registry = new AgentProviderRegistry([codex, claude, openclacky]);
  const service = new ProviderWorkspaceBindingService({ registry });

  for (const provider of registry.descriptors()) {
    assert.equal(provider.capabilities.includes(AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND), true);
    const proof = await service.bindWorkspace({ ...binding, providerId: provider.id });
    const inspected = await service.inspectBinding({ ...binding, providerId: provider.id });
    assert.equal(proof.providerBindingId, binding.providerBindingId);
    assert.equal(proof.bindingGeneration, binding.bindingGeneration);
    assert.equal(proof.canonicalWorkingDirectory, binding.workingDirectory);
    assert.equal(inspected.trustedContextHash, binding.trustedContextHash);
  }
});

test("Codex, Claude, and OpenClacky traverse the same ProviderProjectSessionPort contract", async () => {
  const providers = [
    createCodexAcpProvider({ ...operations("codex:resource"), createSession() {} }, {
      capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE, AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND]
    }),
    createClaudeAcpProvider({}, operations("claude:resource")),
    createOpenClackyProvider({}, operations("openclacky:resource"))
  ];
  const registry = new AgentProviderRegistry(providers);
  const lifecycle = [];
  const port = new ProviderProjectSessionPort({
    workspaceBinding: new ProviderWorkspaceBindingService({ registry }),
    createSession: async (context) => { lifecycle.push(`create:${context.providerId}`); return context; },
    activateSession: async (context) => { lifecycle.push(`activate:${context.providerId}`); },
    compensateSession: async (context) => { lifecycle.push(`compensate:${context.providerId}`); }
  });
  for (const provider of registry.descriptors()) {
    const context = { ...binding, providerId: provider.id };
    await port.createSession(context);
    const proof = await port.bindWorkspace(context, { workingDirectory: binding.workingDirectory });
    assert.equal(proof.providerBindingId, binding.providerBindingId);
    assert.equal((await port.inspectBinding(context)).bindingGeneration, 1);
    await port.activateSession(context);
    await port.compensateSession(context);
  }
  assert.equal(lifecycle.length, 9);
});

test("a Provider without workspace.bind fails explicitly instead of falling back to model Git discovery", async () => {
  const provider = createCodexAcpProvider({ createSession() {} }, {
    capabilities: [AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE]
  });
  const service = new ProviderWorkspaceBindingService({ registry: new AgentProviderRegistry([provider]) });
  await assert.rejects(
    async () => service.bindWorkspace({ ...binding, providerId: provider.descriptor.id }),
    { code: "START_PROVIDER_BIND_UNSUPPORTED" }
  );
});

test("persisted Provider adapter proof validates Store identity and trusted-context bytes", () => {
  const trustedContext = {
    schemaVersion: 2,
    workerSessionId: "session:one",
    startupOperationId: "startup:one",
    logicalSessionId: "session:one",
    providerBindingId: "startup-binding:one",
    bindingGeneration: 1
  };
  const trustedContextHash = startupContextHash(trustedContext);
  const store = {
    getLogicalSession: () => ({
      logicalSessionId: "session:one",
      activeBinding: {
        providerId: "codex-app-server",
        providerSessionId: "codex:resource",
        boundCwd: "/Volumes/T9/worktrees/one"
      }
    }),
    records: { providerWorkspaceBinding: { startupBinding: () => ({
      worker_session_id: "session:one",
      logical_session_id: "session:one",
      binding_generation: 1,
      provider_id: "codex-app-server",
      canonical_worktree_path: "/Volumes/T9/worktrees/one",
      provider_context_hash: trustedContextHash
    }) } }
  };
  const input = { ...binding, providerId: "codex-app-server", trustedContext, trustedContextHash };
  const proof = persistedProviderWorkspaceProof(store, input);
  assert.equal(proof.trustedContextHash, trustedContextHash);
  assert.throws(() => persistedProviderWorkspaceProof(store, {
    ...input, trustedContext: { ...trustedContext, workerSessionId: "session:other" }
  }), { code: "START_PROVIDER_CWD_MISMATCH" });
  assert.throws(
    () => persistedProviderWorkspaceProof(store, { ...input, trustedContext: { ...trustedContext, bindingGeneration: 2 } }),
    { code: "START_PROVIDER_CONTEXT_MISMATCH" }
  );
});
