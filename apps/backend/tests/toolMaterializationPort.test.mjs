import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";
import { appliedToolMaterializationReceipt } from "../src/agent-provider/toolSchemaCapabilities.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { ToolHostMaterializationCoordinator } from "../src/application/toolHostMaterializationCoordinator.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { ToolMaterializationPort } from "../src/application/toolMaterializationPort.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";

async function fixture(options = {}) {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-public-tool-port-"));
  const store = new CorptieStore({
    dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json")
  });
  await store.initialize();
  store.createLogicalSessionRoute({
    logicalSessionId: "logical:one", providerThreadId: "thread:one",
    providerSessionId: "thread:one", bindingId: "binding:one",
    providerId: "fake", boundCwd: directory, sessionName: "Port Session"
  });
  const catalog = options.catalog ?? new HostToolCatalog([
    {
      id: "artifacts",
      tools: [{ name: "corptie_artifact_get", inputSchema: { type: "object" } }],
      execute: () => null
    },
    {
      id: "memory",
      tools: [{ name: "corptie_memory_search", inputSchema: { type: "object" } }],
      execute: () => null
    }
  ]);
  let binding = {
    logicalSessionId: "logical:one", providerBindingId: "binding:one",
    providerId: "fake", providerSessionId: "thread:one", routingVersion: 1,
    state: "active", isCurrent: true, tombstoned: false,
    sessionId: "session:one", sessionKind: "projectChat", projectId: "work:one",
    taskId: null, currentTaskSessionId: null, authorizationRevision: 1
  };
  let applyCount = 0;
  const capability = options.capability ?? {
    bootstrapAttach: true, appendInPlace: true, replaceAtTurnBoundary: false,
    generatedMcpRefresh: false, restrictedGateway: false, bindingReplacement: false,
    capabilityRevision: "fake:native:1"
  };
  const providerPort = {
    probeToolSchemaCapabilities: async () => capability,
    applyToolPlanAtTurnBoundary: async (input) => {
      applyCount += 1;
      if (options.apply) return options.apply(input, {
        setBinding(next) { binding = next; }
      });
      return receipt(input);
    },
    reconcileToolReceipt: async () => ({ status: "unknown" })
  };
  const coordinator = new ToolHostMaterializationCoordinator({
    store, catalog, providerPort,
    resolveBinding: async (logicalSessionId, providerBindingId) => (
      binding.logicalSessionId === logicalSessionId && binding.providerBindingId === providerBindingId
        ? { ...binding } : null
    )
  });
  const port = new ToolMaterializationPort({
    coordinator,
    resolveCurrentBinding: async (logicalSessionId) => (
      binding.logicalSessionId === logicalSessionId ? { ...binding } : null
    )
  });
  return {
    directory, store, coordinator, port, providerPort,
    get binding() { return binding; },
    get applyCount() { return applyCount; }
  };
}

function receipt(input, overrides = {}) {
  return appliedToolMaterializationReceipt({
    providerBindingId: input.binding.providerBindingId,
    providerCapabilityRevision: input.capability.capabilityRevision,
    requestedVersion: input.requestedVersion,
    appliedCatalogVersion: input.catalogVersion,
    appliedDomains: input.appliedDomains,
    appliedExposurePlanHash: input.plan.exposurePlanHash,
    refreshMode: input.plan.refreshMode,
    providerRevision: "fake-provider:confirmed",
    ...overrides
  });
}

test("unloaded domain documentation updates do not block an unchanged applied Session", async () => {
  const catalog = description => new HostToolCatalog([
    { id: "artifacts", tools: [{ name: "corptie_artifact_get", inputSchema: { type: "object" } }], execute: () => null },
    { id: "memory", tools: [{ name: "corptie_memory_search", description, inputSchema: { type: "object" } }], execute: () => null }
  ]);
  const initial = catalog("Original documentation");
  const value = await fixture({ catalog: initial, apply: async input => receipt(input, {
    providerDefinitionsHash: input.plan.providerDefinitionsHash,
    providerContractHash: input.plan.providerContractHash,
    providerDefinitionsCount: input.plan.providerDefinitions.length,
    providerObservationKind: "provider_schema_accepted"
  }) });
  try {
    const before = await value.port.ensureDomainsApplied("logical:one", ["artifacts"]);
    const oldReceipt = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one").providerReceipt;
    const updated = catalog("Updated documentation for an unloaded domain");
    assert.notEqual(initial.snapshot().catalogVersion, updated.snapshot().catalogVersion);
    value.coordinator.catalog = updated;
    const after = await value.port.ensureCurrentApplied("logical:one");
    assert.equal(after.status, "Applied");
    assert.equal(after.appliedVersion, before.appliedVersion);
    assert.equal(after.appliedCatalogVersion, updated.snapshot().catalogVersion);
    assert.equal(value.applyCount, 1);
    const record = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
    assert.deepEqual(record.providerReceipt, oldReceipt);
    assert.equal(record.exposurePlan.compatibilityProof.sourceReceiptId, oldReceipt.receiptId);
    const repeated = await value.port.ensureCurrentApplied("logical:one");
    assert.equal(repeated.receiptId, before.receiptId);
    assert.equal(value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one").resourceVersion, record.resourceVersion);
  } finally {
    await value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("public ToolMaterializationPort resolves the current binding and returns only committed applied domains", async () => {
  const value = await fixture();
  try {
    const memory = await value.port.ensureDomainsApplied(
      "logical:one", ["memory"], { turnExecutionId: "turn:memory" }
    );
    assert.equal(memory.status, "Applied");
    assert.deepEqual(memory.appliedDomains, ["memory"]);
    assert.match(memory.receiptId, /^tool_receipt:/);

    const artifacts = await value.port.ensureDomainsApplied(
      "logical:one", ["artifacts"], { turnExecutionId: "turn:artifacts" }
    );
    assert.deepEqual(artifacts.appliedDomains, ["artifacts", "memory"]);
    assert.equal(await value.port.assertCanonicalToolApplied(
      "logical:one", "corptie_artifact_get"
    ), true);
    const cached = await value.port.ensureDomainsApplied(
      "logical:one", ["artifacts", "memory"], { turnExecutionId: "turn:cached" }
    );
    assert.deepEqual(cached.appliedDomains, ["artifacts", "memory"]);
    assert.equal(value.applyCount, 2);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("an async catalog read reuses the current Worker's receipt without bypassing lost authority", async (t) => {
  const value = await fixture();
  try {
    Object.assign(value.binding, { sessionKind: "worker", taskId: "task:one", currentTaskSessionId: "session:one" });
    const applied = await value.port.ensureDomainsApplied("logical:one", ["artifacts"]);
    const read = t.mock.fn(async (...args) => value.store.getSessionToolCatalogMaterialization(...args));
    value.coordinator.store = { getSessionToolCatalogMaterialization: read };

    assert.deepEqual(await value.port.ensureDomainsApplied("logical:one", ["artifacts"]), applied);
    assert.equal(read.mock.callCount(), 1);
    value.binding.currentTaskSessionId = "session:replacement";
    await assert.rejects(value.port.ensureDomainsApplied("logical:one", ["artifacts"]), { code: "ACTOR_NOT_BOUND" });
    assert.equal(value.applyCount, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("public Port treats an absent empty-domain baseline as no materialization requirement", async () => {
  const value = await fixture();
  try {
    const baseline = await value.port.ensureCurrentApplied(
      "logical:one",
      { turnExecutionId: "turn:baseline" }
    );

    assert.equal(baseline, null);
    assert.equal(value.applyCount, 0);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("public Port accepts a contract-compatible definition upgrade on its first request", async () => {
  const catalog = (field) => new HostToolCatalog([{
    id: "artifacts",
    tools: [{
      name: "corptie_artifact_get",
      inputSchema: { type: "object", properties: { [field]: { type: "string" } } }
    }],
    execute: () => null
  }]);
  const value = await fixture({
    catalog: catalog("artifactId"),
    capability: {
      bootstrapAttach: true, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: false,
      capabilityRevision: "fake:gateway:1"
    },
    apply: async (input) => receipt(input, {
      providerDefinitionsHash: input.plan.providerDefinitionsHash,
      providerContractHash: input.plan.providerContractHash,
      providerDefinitionsCount: input.plan.providerDefinitions.length,
      providerObservationKind: "provider_schema_accepted"
    })
  });
  try {
    await value.port.ensureDomainsApplied("logical:one", ["artifacts"]);
    const upgradedCoordinator = new ToolHostMaterializationCoordinator({
      store: value.store,
      catalog: catalog("artifactName"),
      providerPort: value.providerPort,
      resolveBinding: async () => ({ ...value.binding })
    });
    const upgradedPort = new ToolMaterializationPort({
      coordinator: upgradedCoordinator,
      resolveCurrentBinding: async () => ({ ...value.binding })
    });

    const upgraded = await upgradedPort.ensureDomainsApplied("logical:one", ["artifacts"]);

    assert.equal(upgraded.status, "Applied");
    assert.deepEqual(upgraded.appliedDomains, ["artifacts"]);
    assert.equal(value.applyCount, 1);
    const stored = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
    assert.equal(stored.status, "applied");
    assert.equal(stored.exposurePlan.definitionFreshness, "current");
    assert.notEqual(stored.providerReceipt.appliedVersion, stored.desiredVersion);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Claude startup reaches the strict domain gate after an authenticated MCP observation", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: false, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: true, restrictedGateway: false, bindingReplacement: false,
      capabilityRevision: "fake:mcp:1"
    },
    apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
  });
  let resumed = false;
  let sent = false;
  value.store.createAgent({ id: "agent:one", name: "MCP startup test" });
  const provider = createClaudeAcpProvider({
    async send() {
      assert.equal(resumed, true);
      assert.equal(value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one").status, "applied");
      sent = true;
      return { id: "session:one", turnId: "turn:one", delivery: "accepted" };
    },
    async reconnect() {
      const pending = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
      assert.equal(pending.status, "refreshing");
      assert.equal(pending.appliedVersion, null);
      // The SDK's authenticated tools/list callback is the external boundary.
      await value.coordinator.observeGeneratedMcpToolsList({
        logicalSessionId: "logical:one", providerBindingId: "binding:one",
        desiredVersion: pending.desiredVersion, observationId: "mcp:startup"
      });
      resumed = true;
      return { id: "session:one" };
    }
  }, { attachTools: async () => ({ mcpServers: {} }) });
  const registry = new AgentProviderRegistry([provider]);
  const service = new SessionApplicationService({
    registry,
    toolHostService: new ToolHostService({ resolveInvocation: input => input,
      registry, catalog: value.coordinator.catalog, coordinator: value.coordinator,
      recordRuntimeEvent: (event) => value.store.recordSkillRuntimeEvent(event)
    }),
    toolMaterializationPort: value.port,
    resolveRequiredToolDomains: () => ["artifacts"],
    resolveSessionReference: async () => ({
      sessionId: "session:one", logicalSessionId: "logical:one", bindingId: "binding:one",
      providerId: "claude-sdk", providerSessionId: "thread:one",
      metadata: { session: { agentId: "agent:one", sessionKind: "projectChat" } }
    })
  });
  try {
    await service.resumeSession("session:one", { purpose: "session-create-finalization" });
    assert.equal(resumed, true);
    assert.equal(await value.port.assertCanonicalToolApplied("logical:one", "corptie_artifact_get"), true);
    const event = value.store.selectOne("SELECT status, details_json FROM skill_runtime_events WHERE stage='provider-materialization' ORDER BY rowid DESC LIMIT 1");
    assert.equal(event.status, "info");
    assert.equal(JSON.parse(event.details_json).materializationStatus, "applying");
    await service.sendMessage("session:one", "hello");
    assert.equal(sent, true);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("a conversation tool check accepts tools/list committed before the pending receipt", async () => {
  const value = await fixture({
    capability: { generatedMcpRefresh: true, capabilityRevision: "fake:mcp:1" },
    apply: async ({ binding, requestedVersion }) => {
      await value.coordinator.observeGeneratedMcpToolsList({
        logicalSessionId: binding.logicalSessionId, providerBindingId: binding.providerBindingId,
        desiredVersion: requestedVersion, observationId: "early-list"
      });
      return { status: "awaiting_provider_observation", observationKind: "mcp_tools_list" };
    }
  });
  try {
    const result = await value.port.ensureDomainsApplied("logical:one", ["artifacts"], {
      activeTurn: true, allowPendingProviderObservation: true
    });
    assert.equal(result.status, "Applied");
    assert.match(result.receiptId, /:early-list$/);
    assert.equal(value.applyCount, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("public Port never turns generated MCP registration into Applied", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: false, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: true, restrictedGateway: false, bindingReplacement: false,
      capabilityRevision: "fake:mcp:1"
    },
    apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
  });
  try {
    await assert.rejects(() => value.port.ensureDomainsApplied(
      "logical:one", ["artifacts"], { turnExecutionId: "turn:mcp" }
    ), { code: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN", statusCode: 503 });
    const stored = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
    assert.equal(stored.status, "refreshing");
    assert.equal(stored.appliedVersion, null);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("conversation dispatch may carry generated MCP application into the Provider's first Turn", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: false, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: true, restrictedGateway: false, bindingReplacement: false,
      capabilityRevision: "fake:mcp:1"
    },
    apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
  });
  try {
    value.coordinator.clock = () => "2026-12-04T06:25:35Z";
    await assert.rejects(value.port.ensureDomainsApplied("logical:one", ["artifacts"]),
      { code: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN" });
    value.coordinator.clock = () => "2026-12-04T07:58:25Z";
    const result = await value.port.ensureDomainsApplied(
      "logical:one",
      ["artifacts"],
      { activeTurn: true, allowPendingProviderObservation: true }
    );
    assert.equal(result.status, "PendingProviderObservation");
    assert.equal(result.logicalSessionId, "logical:one");
    assert.equal(value.applyCount, 1);
    const stored = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
    assert.equal(stored.status, "refreshing");
    assert.equal(stored.providerReceipt.status, "awaiting_provider_observation");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("public Port preserves Blocked and Provider Error outcomes as fail-closed errors", async () => {
  const blocked = await fixture();
  try {
    await assert.rejects(() => blocked.port.ensureDomainsApplied(
      "logical:one", ["artifacts"], { activeTurn: true, turnExecutionId: "turn:blocked" }
    ), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED", statusCode: 503 });
    assert.equal(blocked.applyCount, 0);
  } finally {
    blocked.store.close();
    await rm(blocked.directory, { recursive: true, force: true });
  }

  const failed = await fixture({
    apply: async () => {
      throw Object.assign(new Error("provider rejected materialization"), {
        code: "PROVIDER_TOOL_APPLICATION_FAILED"
      });
    }
  });
  try {
    await assert.rejects(() => failed.port.ensureDomainsApplied(
      "logical:one", ["artifacts"], { turnExecutionId: "turn:error" }
    ), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED", statusCode: 503 });
    assert.equal(failed.applyCount, 1);
  } finally {
    failed.store.close();
    await rm(failed.directory, { recursive: true, force: true });
  }
});

test("public Port generation fence rejects a binding change after a valid late receipt", async () => {
  const value = await fixture({
    apply: async (input, control) => {
      control.setBinding({
        ...input.binding,
        providerBindingId: "binding:replacement", providerSessionId: "thread:replacement",
        routingVersion: 2
      });
      return receipt(input);
    }
  });
  try {
    await assert.rejects(() => value.port.ensureDomainsApplied(
      "logical:one", ["artifacts"], { turnExecutionId: "turn:late" }
    ), { code: "SESSION_BINDING_CHANGED" });
    const old = value.store.getSessionToolCatalogMaterialization("logical:one", "binding:one");
    assert.equal(old.status, "applied");
    await assert.rejects(() => value.port.assertCanonicalToolApplied(
      "logical:one", "corptie_artifact_get"
    ), { code: "TOOL_DOMAIN_NOT_APPLIED" });
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("ToolHostService exposes the approved positional Port without signature translation", async () => {
  const calls = [];
  const materializationPort = {
    ensureDomainsApplied(...args) { calls.push(["ensure", ...args]); return { status: "Applied" }; },
    assertCanonicalToolApplied(...args) { calls.push(["assert", ...args]); return true; }
  };
  const service = new ToolHostService({ resolveInvocation: input => input,
    registry: {}, catalog: {}, materializationPort
  });
  const boundary = { turnExecutionId: "turn:service" };
  await service.ensureDomainsApplied("logical:service", ["artifacts"], boundary);
  await service.assertCanonicalToolApplied("logical:service", "corptie_artifact_get");
  assert.deepEqual(calls, [
    ["ensure", "logical:service", ["artifacts"], boundary],
    ["assert", "logical:service", "corptie_artifact_get"]
  ]);
});

test("production composition root installs the public Port over the real coordinator", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  assert.match(source, /new ToolMaterializationPort\(\{\s*coordinator: toolHostMaterializationCoordinator,/);
  assert.match(source, /materializationPort: publicToolMaterializationPort/);
  assert.doesNotMatch(source, /ensureDomainsApplied\([^)]*providerBindingId/);
});
