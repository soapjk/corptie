import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";
import { CODEX_TOOL_SCHEMA_CAPABILITIES } from "../src/agent-provider/providers/codexAcpProvider.mjs";
import { codexAppliedToolProofIsCurrent } from "../src/application/codexToolPlanConfirmation.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { ToolBootstrapBindingPreflight } from "../src/application/toolBootstrapBindingPreflight.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import {
  RegistryToolMaterializationPort,
  ToolHostMaterializationCoordinator
} from "../src/application/toolHostMaterializationCoordinator.mjs";
import { appliedToolMaterializationReceipt } from "../src/agent-provider/toolSchemaCapabilities.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { scheduledSessionTaskDynamicTools } from "../src/application/scheduledSessionTaskDynamicTools.mjs";
import { repairRetiredToolDomainIds } from "../src/store/migrations/retiredToolDomainRepair.mjs";
import { executionChecklistDynamicTools } from "../src/application/executionChecklistDynamicTools.mjs";
import { collaborationDynamicTools } from "../src/collaboration/collaborationDynamicTools.mjs";

async function fixture(overrides = {}) {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-tool-coordinator-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createLogicalSessionRoute({
    logicalSessionId: "logical:worker", providerThreadId: "thread:worker", providerSessionId: "thread:worker",
    bindingId: "binding:worker", providerId: overrides.providerId ?? "fake", boundCwd: directory, sessionName: "Tool Worker"
  });
  const catalog = overrides.catalog ?? new HostToolCatalog([
    {
      id: "artifacts",
      tools: [
        { name: "corptie_artifact_create", inputSchema: { type: "object" } },
        { name: "corptie_artifact_get", inputSchema: { type: "object" } }
      ],
      execute: () => null
    },
    {
      id: "memory",
      tools: [{ name: "corptie_memory_search", inputSchema: { type: "object" } }],
      execute: () => null
    }
  ]);
  const binding = {
    logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
    providerId: overrides.providerId ?? "fake", routingVersion: 1, state: "active", isCurrent: true,
    sessionId: "session:worker", sessionKind: "worker", projectId: "work:one",
    taskId: "task:one", currentTaskSessionId: "session:worker",
    agentId: "agent:shared", authorizationRevision: 1
  };
  let applyCount = 0;
  const port = {
    probeToolSchemaCapabilities: async () => overrides.capability ?? ({
      bootstrapAttach: true, appendInPlace: true, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: false,
      capabilityRevision: "fake:capability:1"
    }),
    applyToolPlanAtTurnBoundary: async (input) => {
      applyCount += 1;
      if (overrides.apply) return overrides.apply(input, applyCount);
      await new Promise((resolve) => setImmediate(resolve));
      return receipt(input);
    },
    reconcileToolReceipt: overrides.reconcile ?? (async () => ({ status: "unknown" }))
  };
  const events = [];
  const coordinator = new ToolHostMaterializationCoordinator({
    store, catalog, providerPort: port,
    resolveBinding: async () => ({ ...binding }),
    onEvent: (type, details) => events.push({ type, details })
  });
  return { directory, store, catalog, binding, coordinator, port, events, get applyCount() { return applyCount; } };
}

function receipt(input, patch = {}) {
  return appliedToolMaterializationReceipt({
    providerBindingId: input.binding.providerBindingId,
    providerCapabilityRevision: input.capability.capabilityRevision,
    requestedVersion: input.requestedVersion,
    appliedCatalogVersion: input.catalogVersion,
    appliedDomains: input.appliedDomains,
    appliedExposurePlanHash: input.plan.exposurePlanHash,
    refreshMode: input.plan.refreshMode,
    providerRevision: "provider:1",
    ...patch
  });
}

async function gatewayFixture(t, overrides = {}) {
  const value = await fixture({
    providerId: "codex-app-server", capability: CODEX_TOOL_SCHEMA_CAPABILITIES,
    apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" }),
    ...overrides
  });
  t.after(async () => {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  });
  const { logicalSessionId, providerBindingId } = value.binding;
  value.scope = { logicalSessionId, providerBindingId };
  value.read = () => value.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
  const context = { binding: value.binding, metadata: value.binding, revalidate: async () => context };
  value.service = new ToolHostService({
    registry: {}, catalog: value.catalog, coordinator: value.coordinator,
    resolveInvocation: input => ({ ...input, actorId: value.binding.agentId, metadata: value.binding, context })
  });
  return value;
}

test("a compatible domain change keeps the original Codex proof across upgrades and late preflight", async t => {
  const { coordinator, scope, binding, read, service } = await gatewayFixture(t);
  const original = await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "first" });
  const expanded = await coordinator.ensureApplied({ ...scope, desiredDomains: ["memory"] });
  binding.authorizationRevision++;
  const { record } = await coordinator.ensureApplied(scope);
  assert.notEqual(record.appliedVersion, expanded.record.appliedVersion);
  assert.notEqual(expanded.record.appliedVersion, original.appliedVersion);
  assert.deepEqual(record.providerReceipt, original.providerReceipt);
  const current = (patch = {}) => codexAppliedToolProofIsCurrent(binding, { ...record, ...patch },
    CODEX_TOOL_SCHEMA_CAPABILITIES.capabilityRevision);
  assert.ok(current());
  const { compatibilityProof, ...plan } = record.exposurePlan;
  const { targetPlanHash, targetVersion, targetCatalogVersion, sourceVersion, ...previousProof } = compatibilityProof;
  assert.equal(targetVersion, record.appliedVersion);
  assert.equal(targetCatalogVersion, record.appliedCatalogVersion);
  assert.equal(sourceVersion, original.appliedVersion);
  assert.equal(targetPlanHash, plan.exposurePlanHash);
  assert.ok(current({ exposurePlan: { ...plan, compatibilityProof: previousProof } }));
  for (const patch of [{ sourceReceiptId: "other" }, { providerContractHash: "other" },
    { sourceVersion: "other" }, { targetVersion: "other" }, { targetPlanHash: "other" }, { targetCatalogVersion: "other" }]) {
    assert.equal(current({ exposurePlan: { ...plan, compatibilityProof: { ...compatibilityProof, ...patch } } }), false);
  }
  assert.equal(current({ exposurePlan: plan }), false);
  const modified = structuredClone(record.exposurePlan);
  modified.providerDefinitions[0].inputSchema.type = "array";
  assert.equal(current({ exposurePlan: modified }), false);
  assert.equal(current({ providerReceipt: { ...record.providerReceipt, providerBindingId: "other" } }), false);
  const preflight = new ToolBootstrapBindingPreflight({
    coordinator, readCandidates: () => [{ logical: scope, binding: { bindingId: scope.providerBindingId },
      record: original, untrustedAppliedProof: true }]
  });
  assert.equal((await preflight.run()).results[0].status, "superseded");
  assert.equal(read().resourceVersion, record.resourceVersion);
  const result = await service.observeGeneratedMcpToolsList({ observationId: "after-upgrade" });
  assert.deepEqual(result.tools.map(tool => tool.name).sort(),
    ["corptie_tool_call", "corptie_tool_catalog_search", "corptie_tool_domain_load"]);
  assert.equal(read().resourceVersion, record.resourceVersion);
});

test("only a fresh authenticated list can repair a missing proof, including an old recovery marker", async t => {
  const value = await gatewayFixture(t);
  const { coordinator, scope, read } = value;
  const applied = await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "initial" });
  const stale = { ...scope, desiredVersion: applied.appliedVersion, observationId: "pinned" };
  value.store.db.run("UPDATE session_tool_catalog_materializations SET provider_receipt_json = ?", [
    JSON.stringify({ ...applied.providerReceipt, receiptId: "untrusted" })
  ]);
  await assert.rejects(coordinator.observeGeneratedMcpToolsList(stale), { observationReason: "invalid_proof" });
  const repaired = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "repair-" + i })));
  const restored = repaired[0];
  assert.match(restored.providerReceipt.providerRevision, /^mcp-tools-list:repair-/);
  assert.equal(new Set(repaired.map(result => result.providerReceipt.receiptId)).size, 1);
  assert.equal(value.events.filter(event => event.type === "provider_tools_list_observed").length, 2);
  await coordinator.markBindingRecoveryRequired(scope.logicalSessionId, scope.providerBindingId,
    "PROVIDER_TOOL_RECOVERY_REQUIRED", "old preflight", restored.resourceVersion);
  await assert.rejects(coordinator.observeGeneratedMcpToolsList({ ...stale, observationKind: "mcp_bootstrap_call" }),
    { observationReason: "not_ready" });
  assert.equal(read().status, "error");
  const count = value.applyCount;
  const recovered = await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "resume" });
  assert.deepEqual(recovered.providerReceipt, restored.providerReceipt);
  assert.equal(read().status, "applied");
  assert.equal(value.applyCount, count);
});

test("a real list can commit while the provider is still returning the pending marker", async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { coordinator, scope, read } = await gatewayFixture(t, {
    apply: async () => {
      started.resolve();
      await release.promise;
      return { status: "awaiting_provider_observation", observationKind: "mcp_tools_list" };
    }
  });
  const preparing = coordinator.ensureApplied(scope);
  await started.promise;
  try {
    await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "early" });
  } finally { release.resolve(); }
  assert.equal((await preparing).status, "applied");
  assert.equal(read().providerReceipt.providerRevision, "mcp-tools-list:early");
});

test("the pending marker winning the receipt CAS permits just one same-attempt retry", async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { coordinator, scope, store } = await gatewayFixture(t, {
    apply: async () => {
      started.resolve();
      await release.promise;
      return { status: "awaiting_provider_observation", observationKind: "mcp_tools_list" };
    }
  });
  const preparing = coordinator.ensureApplied(scope);
  await started.promise;
  let writes = 0;
  coordinator.store = {
    getSessionToolCatalogMaterialization: store.getSessionToolCatalogMaterialization.bind(store),
    recordSessionToolCatalogPendingReceipt: store.recordSessionToolCatalogPendingReceipt.bind(store),
    applySessionToolCatalogReceipt: async (...args) => {
      writes++;
      release.resolve();
      assert.equal((await preparing).status, "applying");
      return store.applySessionToolCatalogReceipt(...args);
    }
  };
  const observed = await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "race" });
  assert.equal(observed.providerReceipt.providerRevision, "mcp-tools-list:race");
  assert.equal(writes, 2);
});

test("a delayed observation cannot claim a different applied plan or changed ownership", async t => {
  const { coordinator, scope, binding, read } = await gatewayFixture(t);
  await coordinator.ensureApplied(scope);
  const resolve = coordinator.resolveBinding;
  let reads = 0;
  coordinator.resolveBinding = async (...args) => {
    if (++reads === 2) binding.ownershipRevision = 2;
    return resolve(...args);
  };
  await assert.rejects(coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "revoked" }),
    { code: "SESSION_BINDING_CHANGED" });
  assert.equal(read().status, "refreshing");
  reads = 0;
  coordinator.resolveBinding = async (...args) => {
    if (++reads === 2) {
      await coordinator.ensureApplied({ ...scope, desiredDomains: ["memory"] });
      await coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "winner" });
    }
    return resolve(...args);
  };
  await assert.rejects(coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "late" }),
    { code: "PROVIDER_TOOL_OBSERVATION_STALE", observationReason: "commit_race" });
  assert.equal(read().providerReceipt.providerRevision, "mcp-tools-list:winner");
});

test("the response cannot pair observed definitions with another catalog revision", async t => {
  const { coordinator, scope, service, read } = await gatewayFixture(t);
  service.skillMcpGateway = { revision: async () => {
    await coordinator.ensureApplied({ ...scope, desiredDomains: ["memory"] });
    return "current";
  } };
  await assert.rejects(service.observeGeneratedMcpToolsList({ observationId: "changed" }),
    { observationReason: "preparation_changed" });
  const result = await service.observeGeneratedMcpToolsList({ observationId: "retry" });
  assert.equal(result.revision, read().desiredVersion + ":current");
  assert.equal(result.appliedVersion, read().appliedVersion);
  assert.equal(result.tools.length, 3);
});

test("a cached bootstrap call is pinned to its startup attempt before business execution", async t => {
  let calls = 0;
  const catalog = new HostToolCatalog([{ id: "artifacts",
    tools: [{ name: "corptie_artifact_get", inputSchema: { type: "object" } }],
    execute: () => ({ calls: ++calls }) }]);
  const { service, read, binding } = await gatewayFixture(t, { catalog });
  const pin = await service.prepareGatewayHandoff({});
  const call = bootstrapGeneration => service.execute({ bootstrapGeneration, tool: "corptie_tool_call",
    arguments: { tool: "corptie_artifact_get", arguments: {} } });
  for (const change of [{ attempt: pin.attempt + 1 }, { desiredCatalogVersion: "old" }, { desiredVersion: "old" },
    { providerBindingId: "other" }, { exposurePlan: { exposurePlanHash: "different" } }]) {
    await assert.rejects(call({ ...pin, ...change }), { observationReason: "version_mismatch" });
  }
  binding.authorizationRevision++;
  await assert.rejects(call(pin), { code: "SESSION_BINDING_CHANGED" });
  binding.authorizationRevision--;
  assert.equal(calls, 0);
  assert.equal(read().status, "refreshing");
  assert.deepEqual(await call(pin), { calls: 1 });
  assert.equal(read().providerReceipt.providerObservationKind, "mcp_bootstrap_call");
});

test("100 concurrent desiredVersion requests single-flight into one Provider apply", async () => {
  const value = await fixture();
  try {
    const results = await Promise.all(Array.from({ length: 100 }, () => value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      phase: "refresh"
    })));
    assert.equal(value.applyCount, 1);
    assert.equal(results.every((result) => result.status === "applied"), true);
    assert.equal(results.filter((result) => result.joined).length, 99);
    const record = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(record.appliedVersion, record.desiredVersion);
    assert.equal(record.appliedDomains[0].domainId, "artifacts");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("pre-ready Worker Session is authorized only by its exact startup operation", async () => {
  const value = await fixture();
  try {
    value.binding.currentTaskSessionId = null;
    value.binding.taskSessionAuthorization = "startup";
    value.binding.startupOperationId = "startup:one";
    const result = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      phase: "bootstrap"
    });
    assert.equal(result.status, "applied");

    value.binding.startupOperationId = null;
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      phase: "bootstrap"
    }), { code: "ACTOR_NOT_BOUND" });
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("pre-ready managed Sandbox Worker is authorized by its ExecutionSpace operation", async () => {
  const value = await fixture();
  try {
    value.binding.currentTaskSessionId = null;
    value.binding.taskSessionAuthorization = "startup";
    value.binding.startupOperationId = "execution-space:one";
    const result = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      phase: "bootstrap"
    });
    assert.equal(result.status, "applied");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("invalidating an applied proof keeps the existing binding and fails readiness closed", async () => {
  const value = await fixture();
  try {
    await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    });
    const invalidated = await value.coordinator.invalidateAppliedProof(
      "logical:worker",
      "binding:worker",
      "PROVIDER_TOOL_RECOVERY_REQUIRED",
      "Explicit Recovery is required."
    );
    assert.equal(invalidated.status, "error");
    assert.equal(invalidated.lastErrorCode, "PROVIDER_TOOL_RECOVERY_REQUIRED");
    assert.equal(invalidated.lastErrorSummary, "Explicit Recovery is required.");
    assert.equal(value.store.getLogicalSession("logical:worker").activeBinding.bindingId, "binding:worker");
    assert.equal(value.events.at(-1).type, "applied_proof_invalidated");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("a bootstrap replacement failure is normalized to a Session recovery requirement", async () => {
  const value = await fixture({
    apply: async () => {
      const error = new Error("Codex did not confirm this Tool schema on thread/start.");
      error.code = "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
      throw error;
    }
  });
  try {
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    }), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED" });
    const normalized = await value.coordinator.markBindingRecoveryRequired(
      "logical:worker",
      "binding:worker",
      "PROVIDER_TOOL_RECOVERY_REQUIRED",
      "Start Session Recovery."
    );
    assert.equal(normalized.status, "error");
    assert.equal(normalized.lastErrorCode, "PROVIDER_TOOL_RECOVERY_REQUIRED");
    assert.equal(normalized.lastErrorSummary, "Start Session Recovery.");
    assert.equal(value.store.getLogicalSession("logical:worker").activeBinding.bindingId, "binding:worker");
    assert.equal(value.events.at(-1).type, "binding_recovery_required");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("description-only definition upgrades adopt the existing Provider contract without another apply", async () => {
  const catalog = (description) => new HostToolCatalog([{
    id: "artifacts",
    tools: [{
      name: "corptie_artifact_create",
      description,
      inputSchema: { type: "object", properties: { title: { type: "string" } } }
    }],
    execute: () => null
  }]);
  const value = await fixture({
    catalog: catalog("Old description"),
    apply: async (input) => receipt(input, {
      providerDefinitionsHash: input.plan.providerDefinitionsHash,
      providerContractHash: input.plan.providerContractHash,
      providerDefinitionsCount: input.plan.providerDefinitions.length,
      providerObservationKind: "provider_schema_accepted"
    })
  });
  try {
    await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    });
    value.store.db.run(
      `UPDATE session_tool_catalog_materializations
       SET status='error', desired_version='legacy-definition-version',
           last_error_code='PROVIDER_TOOL_APPLICATION_UNCONFIRMED'`
    );
    const upgraded = new ToolHostMaterializationCoordinator({
      store: value.store,
      catalog: catalog("New description and usage guidance"),
      providerPort: value.port,
      resolveBinding: async () => ({ ...value.binding }),
      onEvent: (type, details) => value.events.push({ type, details })
    });
    const result = await upgraded.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    });
    assert.equal(result.status, "applied");
    assert.equal(value.applyCount, 1);
    assert.equal(result.record.exposurePlan.definitionFreshness, "stale_compatible");
    assert.notEqual(
      result.record.providerReceipt.providerDefinitionsHash,
      result.record.exposurePlan.providerDefinitionsHash
    );
    assert.equal(
      result.record.providerReceipt.providerContractHash,
      result.record.exposurePlan.providerContractHash
    );
    assert.equal(value.events.at(-1).type, "materialization_definition_compatibility_adopted");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("legacy gateway receipts require fresh proof when the required gateway arguments change", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: true,
      appendInPlace: false,
      replaceAtTurnBoundary: false,
      generatedMcpRefresh: false,
      restrictedGateway: true,
      bindingReplacement: true,
      definitionMetadataRefresh: "none",
      capabilityRevision: "fake:capability:1"
    },
    apply: async (input) => receipt(input, {
      providerDefinitionsHash: input.plan.providerDefinitionsHash,
      providerContractHash: input.plan.providerContractHash,
      providerDefinitionsCount: input.plan.providerDefinitions.length,
      providerObservationKind: "thread_start_accepted"
    })
  });
  try {
    await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    });
    const current = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    const legacyReceipt = { ...current.providerReceipt };
    delete legacyReceipt.providerContractHash;
    legacyReceipt.providerDefinitionsHash = "b57c8ea168bd12a45b3b3f1d832c450027fdf7587d86d0add42654b4531f502f";
    value.store.db.run(
      `UPDATE session_tool_catalog_materializations
       SET status='error', desired_version='legacy-bootstrap-v1',
           provider_receipt_json=?, last_error_code='PROVIDER_TOOL_APPLICATION_UNCONFIRMED'`,
      [JSON.stringify(legacyReceipt)]
    );
    const result = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker"
    });
    assert.equal(result.status, "applied");
    assert.equal(value.applyCount, 2);
    assert.equal(result.record.providerReceipt.providerContractHash, result.plan.providerContractHash);
    assert.notEqual(result.record.providerReceipt.providerDefinitionsHash, legacyReceipt.providerDefinitionsHash);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("direct ensureApplied calls cannot shrink previously desired or applied Tool domains", async () => {
  const value = await fixture();
  try {
    await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: ["memory"]
    });
    await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: []
    });
    const record = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.deepEqual(record.desiredDomains.map((domain) => domain.domainId), ["artifacts", "memory"]);
    assert.deepEqual(record.appliedDomains.map((domain) => domain.domainId), ["artifacts", "memory"]);
    assert.equal(value.applyCount, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("prospective replacement materialization is exact, applied, and remains unpersisted until route commit", async () => {
  const value = await fixture();
  try {
    const source = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: ["memory"]
    });
    const prospectiveBinding = {
      ...value.binding,
      providerBindingId: "binding:replacement",
      providerSessionId: "thread:replacement",
      routingVersion: 2,
      authorizationRevision: 2
    };
    const confirmation = {
      providerRevision: "thread-start:thread:replacement:confirmed",
      providerDefinitionsHash: source.plan.providerDefinitionsHash,
      providerDefinitionsCount: source.plan.providerDefinitions.length,
      providerObservationKind: "thread_start_accepted"
    };
    const prepared = await value.coordinator.prepareAppliedReplacement({
      binding: prospectiveBinding,
      desiredDomains: ["artifacts", "memory"],
      providerConfirmation: confirmation
    });

    assert.equal(prepared.status, "applied");
    assert.equal(prepared.providerBindingId, "binding:replacement");
    assert.equal(prepared.desiredVersion, prepared.appliedVersion);
    assert.equal(prepared.desiredCatalogVersion, prepared.appliedCatalogVersion);
    assert.deepEqual(prepared.appliedDomains.map((domain) => domain.domainId), ["artifacts", "memory"]);
    assert.equal(prepared.providerReceipt.providerDefinitionsHash, confirmation.providerDefinitionsHash);
    assert.equal(prepared.providerReceipt.providerDefinitionsCount, confirmation.providerDefinitionsCount);
    assert.equal(prepared.providerReceipt.providerObservationKind, confirmation.providerObservationKind);
    assert.equal(
      value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:replacement"),
      null
    );

    await assert.rejects(() => value.coordinator.prepareAppliedReplacement({
      binding: { ...prospectiveBinding, providerBindingId: "binding:wrong-proof" },
      desiredDomains: ["artifacts", "memory"],
      providerConfirmation: { ...confirmation, providerDefinitionsHash: "0".repeat(64) }
    }), { code: "PROVIDER_TOOL_RECEIPT_INVALID" });
    await assert.rejects(() => value.coordinator.prepareAppliedReplacement({
      binding: { ...prospectiveBinding, providerBindingId: "binding:legacy-field" },
      desiredDomains: ["artifacts", "memory"],
      providerConfirmation: {
        ...confirmation,
        providerObservationKind: undefined,
        observationKind: confirmation.providerObservationKind
      }
    }), { code: "PROVIDER_TOOL_RECEIPT_INVALID" });
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

for (const providerId of ["claude-sdk", "openclacky"]) {
  test(`${providerId} prospective workspace replacement is desired-only and preserves the requested domain union`, async () => {
    const value = await fixture();
    try {
      const prepared = await value.coordinator.prepareDesiredReplacement({
        binding: {
          ...value.binding,
          providerBindingId: `binding:${providerId}:replacement`,
          providerId,
          providerSessionId: `${providerId}:session:replacement`,
          routingVersion: 2,
          authorizationRevision: 2
        },
        desiredDomains: ["artifacts", "memory"]
      });
      assert.equal(prepared.status, "stale");
      assert.equal(prepared.appliedVersion, null);
      assert.equal(prepared.appliedCatalogVersion, null);
      assert.deepEqual(prepared.appliedDomains, []);
      assert.equal(prepared.providerReceipt, null);
      assert.deepEqual(
        prepared.desiredDomains.map((domain) => domain.domainId),
        ["artifacts", "memory"]
      );
      assert.equal(
        value.store.getSessionToolCatalogMaterialization(
          "logical:worker",
          `binding:${providerId}:replacement`
        ),
        null,
        "preparation must remain side-effect free until the route transaction"
      );
    } finally {
      value.store.close();
      await rm(value.directory, { recursive: true, force: true });
    }
  });
}

test("a previously shrunk error record converges back to the union of its applied domains", async () => {
  const value = await fixture();
  try {
    await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: ["memory"]
    });
    const applied = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    const shrunk = value.store.writeSessionToolCatalogDesired({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker",
      desiredVersion: "incorrectly-shrunk-version",
      desiredCatalogVersion: applied.desiredCatalogVersion,
      desiredDomains: applied.desiredDomains.filter((domain) => domain.domainId === "artifacts"),
      exposurePlan: applied.exposurePlan
    }, applied.resourceVersion);
    const refreshing = value.store.beginSessionToolCatalogRefresh(
      "logical:worker", "binding:worker", shrunk.resourceVersion
    );
    value.store.failSessionToolCatalogRefresh({
      logicalSessionId: "logical:worker",
      providerBindingId: "binding:worker",
      errorCode: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED",
      errorSummary: "simulated process restart"
    }, refreshing.resourceVersion);

    const result = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: []
    });
    assert.equal(result.status, "applied");
    assert.deepEqual(result.record.desiredDomains.map((domain) => domain.domainId), ["artifacts", "memory"]);
    assert.deepEqual(result.record.appliedDomains.map((domain) => domain.domainId), ["artifacts", "memory"]);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("invalid receipt fails closed and preserves the last applied domains", async () => {
  const value = await fixture({ apply: async (input) => receipt(input, { appliedExposurePlanHash: "wrong" }) });
  try {
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    }), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED" });
    const record = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(record.status, "error");
    assert.deepEqual(record.appliedDomains, []);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("desired change while refreshing drops the late receipt and applies the new version", async () => {
  let release;
  let firstInput;
  const value = await fixture({
    apply: async (input, count) => {
      if (count === 1) {
        firstInput = input;
        await new Promise((resolve) => { release = resolve; });
      }
      return receipt(input);
    }
  });
  try {
    const first = value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    });
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    const second = value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
      desiredDomains: ["artifacts", "memory"]
    });
    release();
    const firstResult = await first;
    const secondResult = await second;
    assert.equal(firstResult.status, "stale");
    assert.equal(secondResult.status, "applied");
    assert.notEqual(firstInput.requestedVersion, secondResult.record.desiredVersion);
    assert.equal(value.events.some((event) => event.type === "MATERIALIZATION_RECEIPT_STALE"), true);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("outcome unknown reconciles without resending Provider apply", async () => {
  let pendingReceipt;
  const value = await fixture({
    apply: async (input) => {
      pendingReceipt = receipt(input, { receiptId: "receipt:pending" });
      const error = new Error("Provider connection closed after apply.");
      error.code = "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN";
      error.receipt = pendingReceipt;
      throw error;
    },
    reconcile: async () => ({ status: "applied", receipt: pendingReceipt })
  });
  try {
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    }), { code: "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN" });
    assert.equal(value.applyCount, 1);
    const applied = await value.coordinator.reconcile("logical:worker", "binding:worker");
    assert.equal(applied.status, "applied");
    assert.equal(value.applyCount, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("failed refresh retries from the persisted error state and applies without losing desired state", async () => {
  const value = await fixture({
    apply: async (input, count) => {
      if (count === 1) throw Object.assign(new Error("temporary provider failure"), { code: "PROVIDER_TEMPORARY" });
      return receipt(input);
    }
  });
  try {
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    }), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED" });
    const failed = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(failed.status, "error");
    const recovered = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    });
    assert.equal(recovered.status, "applied");
    assert.equal(recovered.record.appliedVersion, failed.desiredVersion);
    assert.equal(value.applyCount, 2);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("an existing restricted-gateway binding hot-loads a newly registered deferred domain without Provider schema drift", async () => {
  const providerPlans = [];
  const value = await fixture({
    capability: {
      bootstrapAttach: true, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: true,
      capabilityRevision: "fake:restricted-gateway:1"
    },
    apply: async (input) => {
      providerPlans.push(input.plan.providerDefinitions);
      return receipt(input);
    }
  });
  try {
    const initialBindingId = value.binding.providerBindingId;
    const initial = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker",
      providerBindingId: initialBindingId,
      desiredDomains: ["artifacts"]
    });
    const initialCatalogVersion = initial.snapshot.catalogVersion;

    value.catalog.register({
      id: "project-code-next",
      domainId: "project-code-next",
      tools: [{
        name: "corptie_project_code_next_search",
        description: "A newly installed deferred project-code capability.",
        inputSchema: { type: "object" }
      }],
      execute: () => null
    });
    const search = await value.coordinator.search({
      logicalSessionId: "logical:worker",
      providerBindingId: initialBindingId,
      intent: "newly installed deferred project-code"
    });
    assert.notEqual(search.catalogVersion, initialCatalogVersion);
    assert.equal(search.domains.some((domain) => domain.domainId === "project-code-next"), true);

    const loaded = await value.coordinator.loadDomain({
      logicalSessionId: "logical:worker",
      providerBindingId: initialBindingId,
      domainId: "project-code-next",
      expectedCatalogVersion: search.catalogVersion,
      activeTurn: true
    });
    assert.equal(loaded.status, "applied");
    assert.equal(loaded.plan.refreshMode, "restricted_gateway");
    assert.deepEqual(providerPlans[1], providerPlans[0]);
    assert.equal(
      value.store.getLogicalSession("logical:worker").activeBinding.bindingId,
      initialBindingId
    );
    assert.equal(loaded.record.appliedDomains.some((domain) => domain.domainId === "project-code-next"), true);
    assert.equal(value.applyCount, 2);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("renaming an internal domain preserves exact confirmed gateway proof and adopts the new intent", async () => {
  const catalog = new HostToolCatalog([
    { id: "artifacts", tools: [{ name: "corptie_artifact_get", inputSchema: { type: "object" } }], execute: () => null },
    { id: "project-chat", tools: [{ name: "corptie_project_context", inputSchema: { type: "object" } }], execute: () => null }
  ]);
  const value = await fixture({
    catalog,
    capability: {
      bootstrapAttach: true, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: true,
      capabilityRevision: "fake:gateway:1"
    },
    apply: async input => receipt(input, {
      providerDefinitionsHash: input.plan.providerDefinitionsHash,
      providerContractHash: input.plan.providerContractHash,
      providerDefinitionsCount: input.plan.providerDefinitions.length,
      providerObservationKind: "thread_start_accepted",
      providerRevision: "thread-start:old:confirmed"
    })
  });
  value.binding.providerSessionId = "old";
  try {
    const identity = { logicalSessionId: "logical:worker", providerBindingId: "binding:worker" };
    const { record } = await value.coordinator.ensureApplied({ ...identity, desiredDomains: ["project-chat"] });
    const domains = JSON.stringify(record.appliedDomains).replace('"project-chat"', '"work-chat"');
    const proof = { ...record.providerReceipt, appliedDomains: JSON.parse(domains) };
    value.store.db.run(`UPDATE session_tool_catalog_materializations SET desired_domains_json = ?,
      applied_domains_json = ?, provider_receipt_json = ?`, [domains, domains, JSON.stringify(proof)]);
    assert.equal(repairRetiredToolDomainIds({
      db: value.store.db, runDataMigrationOnce: (...args) => value.store.runDataMigrationOnce(...args)
    }).rewritten, 1);
    const migrated = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(migrated.status, "stale");
    assert.deepEqual(migrated.providerReceipt, proof);
    assert.ok(migrated.appliedDomains.some(domain => domain.domainId === "work-chat"));
    const renewed = await value.coordinator.ensureApplied(identity);
    assert.equal(renewed.status, "applied");
    assert.equal(value.applyCount, 1);
    assert.ok(renewed.record.appliedDomains.some(domain => domain.domainId === "project-chat"));
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("a receipt written under a retired domain id is rewritten before the next Turn", async () => {
  // A rename cannot be absorbed on the read path: the desired set for the next
  // Turn is the union of the persisted row, so a translated id would be replayed
  // forever. Startup rewrites the stored intent once, drops the signed receipt
  // that still names the old id, and closes the row so it is re-materialized.
  const catalog = new HostToolCatalog([
    { id: "artifacts", tools: [{ name: "corptie_artifact_get", inputSchema: { type: "object" } }], execute: () => null },
    { id: "project-chat", tools: [{ name: "corptie_project_context", inputSchema: { type: "object" } }], execute: () => null }
  ]);
  const value = await fixture({ catalog });
  try {
    const applied = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: ["project-chat"]
    });
    assert.equal(applied.status, "applied");

    // Rewrite the persisted row to the pre-rename shape.
    for (const column of ["desired_domains_json", "applied_domains_json"]) {
      value.store.db.run(
        `UPDATE session_tool_catalog_materializations SET ${column} = replace(${column}, '"project-chat"', '"work-chat"')
         WHERE logical_session_id = ? AND provider_binding_id = ?`,
        [value.binding.logicalSessionId, value.binding.providerBindingId]
      );
    }

    const repaired = repairRetiredToolDomainIds({
      db: value.store.db,
      runDataMigrationOnce: (...args) => value.store.runDataMigrationOnce(...args)
    });
    assert.equal(repaired.rewritten, 1, "the retired id must be rewritten once, in the stored intent");

    const row = value.store.db.get(
      `SELECT status, applied_version, provider_receipt_json, desired_domains_json
       FROM session_tool_catalog_materializations WHERE logical_session_id = ? AND provider_binding_id = ?`,
      [value.binding.logicalSessionId, value.binding.providerBindingId]
    );
    assert.equal(row.status, "stale", "the row must be re-materialized, not trusted");
    assert.equal(row.applied_version, null);
    assert.equal(row.provider_receipt_json, null, "a receipt that names the old id must never be reused");
    assert.doesNotMatch(row.desired_domains_json, /work-chat/);

    // A second pass is a no-op: the migration marker makes this one-shot.
    assert.equal(repairRetiredToolDomainIds({
      db: value.store.db,
      runDataMigrationOnce: (...args) => value.store.runDataMigrationOnce(...args)
    }).rewritten, 0);

    const rematerialized = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId
    });
    assert.equal(rematerialized.status, "applied");
    assert.deepEqual(
      rematerialized.record.desiredDomains.map((domain) => domain.domainId).sort(),
      ["artifacts", "project-chat"]
    );
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("an unmaterializable domain reports that no Turn was submitted", async () => {
  // The dispatch queue can only settle a failure it knows was local. Without
  // this tag the operation is held open forever as an unacknowledged send.
  const value = await fixture();
  try {
    await assert.rejects(
      value.coordinator.ensureApplied({
        logicalSessionId: value.binding.logicalSessionId,
        providerBindingId: value.binding.providerBindingId,
        desiredDomains: ["retired-domain"]
      }),
      (error) => {
        assert.equal(error.code, "TOOL_DOMAIN_NOT_FOUND");
        assert.equal(error.dispatchState, "not_dispatched");
        return true;
      }
    );
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("catalog search tokenizes natural-language intent and normalized domain hints", async () => {
  const value = await fixture();
  try {
    value.catalog.register({
      id: "task-acceptance",
      tools: [{
        name: "corptie_task_report_acceptance",
        description: "Report criterion-by-criterion acceptance evidence for the Task bound to this Session.",
        inputSchema: { type: "object" }
      }],
      execute: () => null
    });

    const materialized = await value.coordinator.ensureApplied({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      desiredDomains: ["task-acceptance"]
    });
    assert.equal(materialized.status, "applied");
    assert.equal(
      materialized.record.appliedDomains.some((domain) => domain.domainId === "task-acceptance"),
      true
    );
    assert.equal(
      materialized.record.appliedDomains.some((domain) => domain.domainId === "work-item-acceptance"),
      false
    );

    const result = await value.coordinator.search({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      intent: "Call the acceptance evidence reporting tool for the current Task binding",
      domainHint: "Task acceptance"
    });

    assert.deepEqual(result.domains.map((domain) => domain.domainId), ["task-acceptance"]);
    assert.deepEqual(result.domains[0].tools.map((tool) => tool.canonicalName), [
      "corptie_task_report_acceptance"
    ]);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("an explicit @Session message query recommends direct Channel open", async () => {
  const value = await fixture();
  try {
    value.catalog.register({
      id: "collaboration",
      tools: collaborationDynamicTools,
      execute: () => null
    });
    const result = await value.coordinator.search({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      intent: "给 @automation工具维护 发送协作消息"
    });

    assert.equal(result.domains[0].domainId, "collaboration");
    assert.equal(result.domains[0].recommendedTool, "corptie_collaboration_channel_open");
    assert.equal(result.domains[0].tools[0].canonicalName, "corptie_collaboration_channel_open");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Task creation discovery survives wrong hints and mixed Chinese/English without loading or creating", async () => {
  const value = await fixture();
  try {
    value.catalog.register({ id: "collaboration", tools: collaborationDynamicTools, execute: () => { throw new Error("discovery must not execute"); } });
    value.catalog.register({ id: "scheduled-tasks", tools: scheduledSessionTaskDynamicTools, execute: () => null });
    for (const [intent, domainHint] of [
      ["Create a new Task in current Project with description and attach existing research design Artifact references", "tasks"],
      ["corptie_collaboration_tasks_create", "collaboration-tasks"],
      ["corptie_collaboration_tasks_create", "totally-wrong"],
      ["新建工作任务 创建Task 非定时任务", "task-management"],
      ["创建独立Task并指定Agent", "collaboration"],
      ["创建子任务", "scheduled-tasks"]
    ]) {
      const result = await value.coordinator.search({ logicalSessionId: value.binding.logicalSessionId,
        providerBindingId: value.binding.providerBindingId, intent, domainHint });
      assert.equal(result.domains[0].domainId, "collaboration", intent);
      assert.equal(result.domains[0].recommendedTool, intent === "创建子任务" ? "corptie_child_create" : "corptie_collaboration_tasks_create", intent);
      assert.equal(result.domains[0].tools[0].canonicalName, result.domains[0].recommendedTool);
      assert.equal(result.domains[0].tools.filter(tool => tool.recommended).length, 1);
    }
    assert.equal(value.applyCount, 0);
    const empty = await value.coordinator.search({ logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId, intent: "zzzzzzqvnp", domainHint: "collaboration" });
    assert.deepEqual(empty.domains, []);
  } finally { value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});

test("Automation product terminology and historical hints discover one complete recommended contract", async () => {
  const value = await fixture();
  try {
    value.catalog.register({
      id: "scheduled-tasks",
      tools: scheduledSessionTaskDynamicTools,
      execute: () => null
    });
    for (const intent of ["自动化", "Automation", "计划任务", "scheduled task"]) {
      const result = await value.coordinator.search({
        logicalSessionId: value.binding.logicalSessionId,
        providerBindingId: value.binding.providerBindingId,
        intent,
        domainHint: intent === "Automation" ? "automations" : undefined
      });
      assert.deepEqual(result.domains.map((domain) => domain.domainId), ["scheduled-tasks"], intent);
      const domain = result.domains[0];
      assert.equal(domain.recommendedTool, "corptie_automations_create", intent);
      assert.equal(domain.tools[0].canonicalName, "corptie_automations_create", intent);
      assert.ok(domain.tools[0].inputSchema.properties.schedule_type, intent);
      assert.equal(domain.tools[0].minimalExample.schedule_type, "after", intent);
    }
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("long-running background work ranks scheduled-tasks first and recommends Automation creation", async () => {
  const value = await fixture();
  try {
    value.catalog.register({
      id: "background-observability",
      tools: [{
        name: "corptie_background_status",
        description: "Inspect background task completion status for the current Session.",
        inputSchema: { type: "object" }
      }],
      execute: () => null
    });
    value.catalog.register({
      id: "scheduled-tasks",
      tools: scheduledSessionTaskDynamicTools,
      execute: () => null
    });

    const result = await value.coordinator.search({
      logicalSessionId: value.binding.logicalSessionId,
      providerBindingId: value.binding.providerBindingId,
      intent: "A long-running background task should wake this Session when the process exits"
    });

    assert.equal(result.domains[0].domainId, "scheduled-tasks");
    assert.equal(result.domains[0].recommendedTool, "corptie_automations_create");
    assert.equal(result.domains[0].tools[0].canonicalName, "corptie_automations_create");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("unconfirmed bootstrap-only Tool schema is marked safe for one binding replacement before dispatch", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: true, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: true,
      capabilityRevision: "fake:bootstrap-replacement:1"
    },
    apply: async () => {
      const error = new Error("Provider did not retain the thread/start Tool schema receipt.");
      error.code = "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
      throw error;
    }
  });
  try {
    await assert.rejects(
      () => value.coordinator.ensureApplied({
        logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
      }),
      (error) => error?.code === "PROVIDER_TOOL_RECOVERY_REQUIRED"
        && error.dispatchState === "not_sent"
        && error.cause?.code === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
        && error.recoveryAction === "replace_provider_binding"
        && error.replacementReason === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
    );
    const failed = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(failed.status, "error");
    assert.equal(failed.lastErrorCode, "PROVIDER_TOOL_RECOVERY_REQUIRED");
    await assert.rejects(() => value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    }), { code: "PROVIDER_TOOL_RECOVERY_REQUIRED" });
    assert.equal(value.applyCount, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("all confirmed pre-dispatch Tool schema failures remain safely retryable", async () => {
  const value = await fixture({
    apply: async () => {
      const error = new Error("Provider rejected the materialized schema receipt.");
      error.code = "PROVIDER_TOOL_RECEIPT_INVALID";
      throw error;
    }
  });
  try {
    await assert.rejects(
      () => value.coordinator.ensureApplied({
        logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
      }),
      (error) => error?.code === "SESSION_TOOL_CATALOG_REFRESH_FAILED"
        && error.dispatchState === "not_sent"
        && error.recoveryAction === undefined
    );
    const failed = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(failed.status, "error");
    assert.equal(failed.lastErrorCode, "PROVIDER_TOOL_RECEIPT_INVALID");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("an active Turn records desired state but never mutates Provider tool schemas", async () => {
  const value = await fixture();
  try {
    const result = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker", activeTurn: true
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "active_turn");
    assert.equal(value.applyCount, 0);
    const record = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(record.status, "stale");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

for (const gatewayOnly of [false, true]) test(`generated MCP ${gatewayOnly ? "fixed gateway" : "direct"} stays applying until the Provider performs tools/list for the exact generation`, async () => {
  const value = await fixture({
    providerId: gatewayOnly ? "codex-app-server" : "fake",
    capability: gatewayOnly ? CODEX_TOOL_SCHEMA_CAPABILITIES : {
      generatedMcpRefresh: true, capabilityRevision: "fake:mcp:1"
    },
    apply: async () => ({
      status: "awaiting_provider_observation",
      observationKind: "mcp_tools_list"
    })
  });
  try {
    const pending = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker", activeTurn: true
    });
    assert.equal(pending.status, "applying");
    assert.equal(pending.record.status, "refreshing");
    assert.equal(pending.record.appliedVersion, null);
    assert.equal(pending.record.providerReceipt.status, "awaiting_provider_observation");

    await assert.rejects(() => value.coordinator.observeGeneratedMcpToolsList({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
      desiredVersion: "old-generation", observationId: "observation:old"
    }), { code: "PROVIDER_TOOL_OBSERVATION_STALE" });
    assert.equal(
      value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker").status,
      "refreshing"
    );

    const applied = await value.coordinator.observeGeneratedMcpToolsList({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
      desiredVersion: pending.record.desiredVersion, observationId: "observation:current"
    });
    assert.equal(applied.status, "applied");
    assert.equal(applied.appliedVersion, pending.record.desiredVersion);
    assert.match(applied.providerReceipt.providerRevision, /^mcp-tools-list:/);
    if (gatewayOnly) assert.equal(codexAppliedToolProofIsCurrent(value.binding, applied, CODEX_TOOL_SCHEMA_CAPABILITIES.capabilityRevision), true);

    const duplicate = await value.coordinator.observeGeneratedMcpToolsList({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
      desiredVersion: pending.record.desiredVersion, observationId: "observation:duplicate"
    });
    assert.equal(duplicate.resourceVersion, applied.resourceVersion);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

for (const changed of [false, true]) test(`a competing pending MCP receipt is ${changed ? "stale for a different plan" : "still applying for the same plan"}`, async () => {
  const scope = { logicalSessionId: "logical:worker", providerBindingId: "binding:worker" };
  const value = await fixture({
    providerId: "codex-app-server", capability: CODEX_TOOL_SCHEMA_CAPABILITIES,
    apply: async ({ requestedVersion }, count) => {
      const pending = { status: "awaiting_provider_observation", observationKind: "mcp_tools_list" };
      if (changed && count === 1) {
        await value.coordinator.ensureApplied({ ...scope, desiredDomains: ["memory"] });
      } else {
        const row = value.store.getSessionToolCatalogMaterialization(scope.logicalSessionId, scope.providerBindingId);
        value.store.recordSessionToolCatalogPendingReceipt({
          ...scope, providerReceipt: { ...pending, requestedVersion, providerBindingId: scope.providerBindingId }
        }, row.resourceVersion);
      }
      return pending;
    }
  });
  try {
    const result = await value.coordinator.ensureApplied({ ...scope, activeTurn: true });
    assert.equal(result.status, changed ? "stale" : "applying");
    assert.equal(result.record.status, "refreshing");
    assert.equal(result.record.providerReceipt.requestedVersion, result.record.desiredVersion);
    assert.equal(value.applyCount, changed ? 2 : 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

for (const legacyStatus of ["stale", "refreshing", "error"]) {
  test(`generated MCP repairs persisted create-mode ${legacyStatus} rows before observing tools/list`, async () => {
    const value = await fixture({
      capability: { generatedMcpRefresh: true, capabilityRevision: "fake:mcp:1" },
      apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
    });
    try {
      const scope = { logicalSessionId: "logical:worker", providerBindingId: "binding:worker" };
      const created = await value.coordinator.ensureApplied({ ...scope, phase: "create" });
      assert.equal(created.record.exposurePlan.refreshMode, "generated_mcp_refresh");
      // Reconstruct the durable legacy replacement state, including its unchanged
      // ownership hash/version. A current planner must not mistake it for ready.
      let legacy = value.store.writeSessionToolCatalogDesired({
        ...created.record,
        exposurePlan: { ...created.record.exposurePlan, refreshMode: "create" }
      }, created.record.resourceVersion);
      if (legacyStatus !== "stale") {
        legacy = value.store.beginSessionToolCatalogRefresh(scope.logicalSessionId, scope.providerBindingId, legacy.resourceVersion);
        legacy = value.store.recordSessionToolCatalogPendingReceipt({
          ...scope, providerReceipt: created.record.providerReceipt
        }, legacy.resourceVersion);
        if (legacyStatus === "error") {
          legacy = await value.coordinator.failPendingApplication(scope.logicalSessionId, scope.providerBindingId,
            "PROVIDER_TOOL_APPLICATION_UNCONFIRMED", "legacy timeout", legacy);
        } else {
          await assert.rejects(value.coordinator.observeGeneratedMcpToolsList({ ...scope, observationId: "legacy" }),
            { code: "PROVIDER_TOOL_OBSERVATION_CONFLICT" });
        }
      }
      assert.equal(legacy.status, legacyStatus);
      const pending = await value.coordinator.ensureApplied({ ...scope, phase: "refresh" });
      assert.equal(pending.record.exposurePlan.refreshMode, "generated_mcp_refresh");
      assert.equal(pending.record.desiredVersion, created.record.desiredVersion);
      assert.equal(pending.status, "applying");
      assert.equal(pending.record.appliedVersion, null);
      assert.equal(value.applyCount, 2);
      const applied = await value.coordinator.observeGeneratedMcpToolsList({
        ...scope, observationId: "actual-tools-list", desiredVersion: pending.record.desiredVersion
      });
      assert.equal(applied.status, "applied");
      assert.equal(applied.appliedVersion, pending.record.desiredVersion);
      assert.equal(applied.providerReceipt.refreshMode, "generated_mcp_refresh");
    } finally {
      value.store.close();
      await rm(value.directory, { recursive: true, force: true });
    }
  });
}

test("unconfirmed generated MCP application fails closed without advancing applied state", async () => {
  const value = await fixture({
    capability: {
      bootstrapAttach: false, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: true, restrictedGateway: false, bindingReplacement: false,
      capabilityRevision: "fake:mcp:1"
    },
    apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
  });
  try {
    const pending = await value.coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    });
    const failed = await value.coordinator.failPendingApplication(
      "logical:worker", "binding:worker",
      "PROVIDER_TOOL_APPLICATION_UNCONFIRMED", "tools/list was not observed", pending.record
    );
    assert.equal(failed.status, "error");
    assert.equal(failed.appliedVersion, null);
    assert.equal(failed.lastErrorCode, "PROVIDER_TOOL_APPLICATION_UNCONFIRMED");
    await assert.rejects(() => value.coordinator.observeGeneratedMcpToolsList({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
      observationId: "observation:late"
    }), { code: "PROVIDER_TOOL_OBSERVATION_STALE" });
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("a pending application timeout cannot fail another generation or refresh attempt", async (t) => {
  const mutations = [
    ["desired version", (record) => ({ ...record, desiredVersion: "desired:older" })],
    ["catalog version", (record) => ({ ...record, desiredCatalogVersion: "catalog:older" })],
    ["exposure plan", (record) => ({ ...record, exposurePlan: { ...record.exposurePlan, exposurePlanHash: "plan:older" } })],
    ["binding", (record) => ({ ...record, providerBindingId: "binding:other" })],
    ["Session", (record) => ({ ...record, logicalSessionId: "logical:other" })],
    ["refresh CAS", (record) => ({ ...record, resourceVersion: record.resourceVersion - 1 })]
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, async () => {
      const value = await fixture({
        capability: {
          bootstrapAttach: false, appendInPlace: false, replaceAtTurnBoundary: false,
          generatedMcpRefresh: true, restrictedGateway: false, bindingReplacement: false,
          capabilityRevision: "fake:mcp:1"
        },
        apply: async () => ({ status: "awaiting_provider_observation", observationKind: "mcp_tools_list" })
      });
      try {
        const pending = await value.coordinator.ensureApplied({
          logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
        });
        const unchanged = await value.coordinator.failPendingApplication(
          "logical:worker", "binding:worker", "PROVIDER_TOOL_APPLICATION_UNCONFIRMED",
          "old confirmation timed out", mutate(pending.record)
        );
        assert.deepEqual(unchanged, pending.record);
        assert.equal(value.events.some((event) => event.type === "provider_application_failed"), false);
        const applied = await value.coordinator.observeGeneratedMcpToolsList({
          logicalSessionId: "logical:worker", providerBindingId: "binding:worker",
          desiredVersion: pending.record.desiredVersion, observationId: "observation:after-old-timeout"
        });
        assert.equal(applied.status, "applied");
      } finally {
        value.store.close();
        await rm(value.directory, { recursive: true, force: true });
      }
    });
  }
});

test("pending timeout fences are rechecked after asynchronous binding resolution", async () => {
  const expected = {
    logicalSessionId: "logical:pending", providerBindingId: "binding:pending",
    desiredVersion: "desired:pending", desiredCatalogVersion: "catalog:pending",
    exposurePlan: { exposurePlanHash: "plan:pending" }, resourceVersion: 3, status: "refreshing"
  };
  let current = expected;
  let releaseBinding;
  const bindingReady = new Promise((resolve) => { releaseBinding = resolve; });
  let failures = 0;
  const coordinator = new ToolHostMaterializationCoordinator({
    catalog: {}, providerPort: {},
    resolveBinding: () => bindingReady,
    store: {
      getSessionToolCatalogMaterialization: () => current,
      failSessionToolCatalogRefresh: () => { failures += 1; }
    }
  });
  const timeout = coordinator.failPendingApplication(
    expected.logicalSessionId, expected.providerBindingId,
    "PROVIDER_TOOL_APPLICATION_UNCONFIRMED", "old timeout", expected
  );
  current = { ...expected, desiredVersion: "desired:newer", resourceVersion: 4 };
  releaseBinding({
    logicalSessionId: expected.logicalSessionId, providerBindingId: expected.providerBindingId,
    state: "active", isCurrent: true
  });
  assert.equal(await timeout, current);
  assert.equal(failures, 0);
  await assert.rejects(() => coordinator.failPendingApplication(
    expected.logicalSessionId, expected.providerBindingId,
    "PROVIDER_TOOL_APPLICATION_UNCONFIRMED", "binding-only timeout"
  ), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED" });
  assert.equal(failures, 0);
});

test("Registry port never converts a local restricted gateway registration into applied", async () => {
  const value = await fixture();
  const provider = {
    probeToolSchemaCapabilities: async () => ({
      bootstrapAttach: true, appendInPlace: false, replaceAtTurnBoundary: false,
      generatedMcpRefresh: false, restrictedGateway: true, bindingReplacement: false,
      capabilityRevision: "fake:gateway:1"
    })
  };
  const coordinator = new ToolHostMaterializationCoordinator({
    store: value.store,
    catalog: value.catalog,
    providerPort: new RegistryToolMaterializationPort({ registry: { get: () => provider } }),
    resolveBinding: async () => ({ ...value.binding })
  });
  try {
    await assert.rejects(() => coordinator.ensureApplied({
      logicalSessionId: "logical:worker", providerBindingId: "binding:worker"
    }), { code: "SESSION_TOOL_CATALOG_REFRESH_FAILED" });
    const record = value.store.getSessionToolCatalogMaterialization("logical:worker", "binding:worker");
    assert.equal(record.status, "error");
    assert.equal(record.appliedVersion, null);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("the reported checklist query ranks the checklist contract before Task creation", async () => {
  const value = await fixture();
  try {
    value.catalog.register({ id: "collaboration", tools: collaborationDynamicTools, execute: () => assert.fail("read only") });
    value.catalog.register({ id: "execution-checklist", tools: executionChecklistDynamicTools, execute: () => assert.fail("read only") });
    for (const intent of ["execution checklist create update task checklist items", "创建任务清单并更新事项", "用清单模式完成剩下的任务"]) {
      const result = await value.coordinator.search({ logicalSessionId: value.binding.logicalSessionId,
        providerBindingId: value.binding.providerBindingId, intent, domainHint: "checklist" });
      const first = result.domains[0];
      assert.equal(first.domainId, "execution-checklist", intent);
      assert.equal(first.recommendedTool, "corptie_execution_checklist_manage");
      assert.ok(first.tools[0].inputSchema.properties.action.enum.includes("create"));
      assert.ok(JSON.stringify(result).indexOf('"domainId":"execution-checklist"') < 1000);
    }
  } finally { value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});

for (const legacy of [false, true]) test(`fixed MCP gateway reuses ${legacy ? 'legacy' : 'complete'} observation when a business domain loads`, async () => {
  const value = await fixture({
    capability: { generatedMcpRefresh: true, restrictedGateway: true, capabilityRevision: 'fake:mcp:1' },
    apply: async () => ({ status: 'awaiting_provider_observation', observationKind: 'mcp_tools_list' })
  });
  const scope = { logicalSessionId: 'logical:worker', providerBindingId: 'binding:worker' };
  try {
    const pending = await value.coordinator.ensureApplied(scope);
    const applied = await value.coordinator.observeGeneratedMcpToolsList({ ...scope,
      desiredVersion: pending.record.desiredVersion, observationId: 'real-observation' });
    assert.equal(applied.providerReceipt.providerObservationKind, 'mcp_tools_list');
    assert.equal(applied.providerReceipt.providerDefinitionsCount, 3);
    if (legacy) {
      const oldReceipt = { ...applied.providerReceipt };
      delete oldReceipt.providerObservationKind;
      delete oldReceipt.providerDefinitionsCount;
      value.store.db.run('UPDATE session_tool_catalog_materializations SET provider_receipt_json = ? WHERE logical_session_id = ?',
        [JSON.stringify(oldReceipt), scope.logicalSessionId]);
    }
    const loaded = await value.coordinator.ensureApplied({ ...scope, desiredDomains: ['memory'], activeTurn: true });
    assert.equal(loaded.status, 'applied');
    assert.equal(value.applyCount, 1);
    assert.ok(loaded.record.appliedDomains.some(domain => domain.domainId === 'memory'));
  } finally { value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});

test('old pending MCP observation fails boundedly in-turn but a real late observation can recover', async () => {
  const value = await fixture({
    capability: { generatedMcpRefresh: true, restrictedGateway: true, capabilityRevision: 'fake:mcp:1' },
    apply: async () => ({ status: 'awaiting_provider_observation', observationKind: 'mcp_tools_list' })
  });
  const scope = { logicalSessionId: 'logical:worker', providerBindingId: 'binding:worker' };
  try {
    value.coordinator.clock = () => '2026-01-01T00:00:00Z';
    const pending = await value.coordinator.ensureApplied(scope);
    value.coordinator.clock = () => '2026-01-01T00:01:00Z';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(value.coordinator.ensureApplied({ ...scope, activeTurn: true }),
        { code: 'PROVIDER_TOOL_OBSERVATION_TIMEOUT' });
    }
    assert.equal(value.applyCount, 1);
    assert.equal((await value.coordinator.ensureApplied(scope)).status, 'applying');
    const recovered = await value.coordinator.observeGeneratedMcpToolsList({ ...scope,
      desiredVersion: pending.record.desiredVersion, observationId: 'actual-late-read' });
    assert.equal(recovered.status, 'applied');
  } finally { value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});

test('direct MCP contract expansion still requires a new observation', async () => {
  const value = await fixture({
    capability: { generatedMcpRefresh: true, restrictedGateway: false, capabilityRevision: 'fake:mcp:1' },
    apply: async () => ({ status: 'awaiting_provider_observation', observationKind: 'mcp_tools_list' })
  });
  const scope = { logicalSessionId: 'logical:worker', providerBindingId: 'binding:worker' };
  try {
    const first = await value.coordinator.ensureApplied(scope);
    await value.coordinator.observeGeneratedMcpToolsList({ ...scope, desiredVersion: first.record.desiredVersion, observationId: 'first' });
    const expanded = await value.coordinator.ensureApplied({ ...scope, desiredDomains: ['memory'], activeTurn: true });
    assert.equal(expanded.status, 'applying');
    assert.equal(value.applyCount, 2);
    await assert.rejects(value.coordinator.observeGeneratedMcpToolsList({ ...scope,
      desiredVersion: first.record.desiredVersion, observationId: 'stale' }), { code: 'PROVIDER_TOOL_OBSERVATION_STALE' });
  } finally { value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});

test("delegated coordination Sessions materialize ordinary Provider tools only for their bound Task", async () => {
  const value = await fixture();
  try {
    value.binding.currentTaskSessionId = "session:main";
    value.binding.taskSessionAuthorization = "request-shadow";
    const ensure = () => value.coordinator.ensureApplied({logicalSessionId:value.binding.logicalSessionId,
      providerBindingId:value.binding.providerBindingId, phase:"bootstrap"});
    value.binding.delegation = {executionPolicy:"delegated-session", taskId:"another-task"};
    await assert.rejects(ensure(), {code:"ACTOR_NOT_BOUND"});
    value.binding.delegation.taskId = value.binding.taskId;
    await ensure();
    assert.ok(value.applyCount > 0);
  } finally { await value.store.close(); await rm(value.directory, { recursive: true, force: true }); }
});
