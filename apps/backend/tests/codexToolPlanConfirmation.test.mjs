import assert from "node:assert/strict";
import test from "node:test";
import { CodexAppServerClient } from "../src/adapters/codexAppServer.mjs";
import { createCodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import {
  codexAppliedToolProofIsCurrent,
  confirmOrRestoreCodexToolPlan
} from "../src/application/codexToolPlanConfirmation.mjs";
import {
  providerContractHashFromReceipt,
  schemaHash,
  toolDefinitionsContractHash
} from "../src/application/hostToolCatalog.mjs";

const definitions = [{
  name: "corptie_tool_call",
  description: "Restricted gateway",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
}];
const binding = {
  logicalSessionId: "logical:one",
  providerBindingId: "binding:one",
  providerSessionId: "thread:one",
  providerId: "codex-app-server"
};
const plan = {
  providerDefinitions: definitions,
  providerDefinitionsHash: schemaHash(definitions),
  exposurePlanHash: "exposure:one",
  bootstrapSchemaHash: "bootstrap:one",
  refreshMode: "restricted_gateway"
};
const request = {
  capabilityRevision: "capability:one",
  requestedVersion: "materialization:one",
  catalogVersion: "catalog:one",
  appliedDomains: [{ domainId: "artifacts" }]
};

function restartedRuntime() {
  return createCodexProviderRuntime({ client: new CodexAppServerClient() });
}

function storeWith(patch = {}) {
  return {
    getSessionToolCatalogMaterialization: async () => ({
      exposurePlan: { bootstrapSchemaHash: patch.recordBootstrapSchemaHash ?? plan.bootstrapSchemaHash },
      appliedVersion: patch.recordAppliedVersion ?? patch.appliedVersion ?? request.requestedVersion,
      appliedCatalogVersion: request.catalogVersion,
      appliedDomains: request.appliedDomains,
      providerReceipt: {
        providerBindingId: binding.providerBindingId,
        providerCapabilityRevision: request.capabilityRevision,
        requestedVersion: request.requestedVersion,
        appliedVersion: request.requestedVersion,
        appliedCatalogVersion: request.catalogVersion,
        appliedExposurePlanHash: plan.exposurePlanHash,
        appliedDomains: request.appliedDomains,
        refreshMode: plan.refreshMode,
        providerRevision: `thread-start:${binding.providerSessionId}:confirmed`,
        providerDefinitionsHash: plan.providerDefinitionsHash,
        providerDefinitionsCount: definitions.length,
        providerObservationKind: "thread_start_accepted",
        ...patch
      }
    })
  };
}

test("a restarted Codex runtime restores an exact thread-start Tool receipt", async () => {
  const runtime = restartedRuntime();
  const confirmation = await confirmOrRestoreCodexToolPlan({
    runtime, store: storeWith(), binding, plan, request
  });
  assert.equal(confirmation.restored, true);
  assert.equal(runtime.confirmThreadToolPlan(binding.providerSessionId, definitions).restored, true);
  assert.equal(runtime.confirmThreadToolPlan(binding.providerSessionId, definitions).providerObservationKind,
    "thread_start_accepted");
});

test("startup proof reconstructs a missing contract hash from an exact legacy definition receipt", () => {
  const capabilityRevision = "codex-app-server:tool-schema:5";
  const record = {
    exposurePlan: {
      capabilityRevision,
      providerDefinitions: definitions
    },
    providerReceipt: {
      providerBindingId: binding.providerBindingId,
      providerCapabilityRevision: capabilityRevision,
      providerRevision: `thread-start:${binding.providerSessionId}:confirmed`,
      providerDefinitionsHash: schemaHash(definitions),
      providerDefinitionsCount: definitions.length,
      providerObservationKind: "thread_start_accepted"
    }
  };

  assert.equal(
    codexAppliedToolProofIsCurrent(binding, record, capabilityRevision),
    true
  );
  assert.equal(record.exposurePlan.providerContractHash, undefined);
});

test("startup proof still rejects contract drift when the persisted contract is explicit", () => {
  const capabilityRevision = "codex-app-server:tool-schema:5";
  const record = {
    exposurePlan: {
      capabilityRevision,
      providerDefinitions: definitions,
      providerContractHash: toolDefinitionsContractHash([{
        ...definitions[0],
        inputSchema: { type: "object", required: ["changed"] }
      }])
    },
    providerReceipt: {
      providerCapabilityRevision: capabilityRevision,
      providerRevision: `thread-start:${binding.providerSessionId}:confirmed`,
      providerDefinitionsHash: schemaHash(definitions),
      providerDefinitionsCount: definitions.length,
      providerObservationKind: "thread_start_accepted"
    }
  };

  assert.equal(
    codexAppliedToolProofIsCurrent(binding, record, capabilityRevision),
    false
  );
});

test("persisted legacy thread-fork claims are never restored as Provider confirmation", async () => {
  await assert.rejects(() => confirmOrRestoreCodexToolPlan({
    runtime: restartedRuntime(),
    store: storeWith({ providerRevision: `thread-fork:${binding.providerSessionId}:claimed` }),
    binding,
    plan,
    request
  }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
});

test("Tool-schema confirmation survives a new authorization materialization generation", async () => {
  const runtime = restartedRuntime();
  const confirmation = await confirmOrRestoreCodexToolPlan({
    runtime,
    store: storeWith({
      requestedVersion: "materialization:previous",
      appliedVersion: "materialization:previous",
      appliedExposurePlanHash: "exposure:previous"
    }),
    binding,
    plan,
    request
  });
  assert.equal(confirmation.restored, true);
  assert.equal(runtime.confirmThreadToolPlan(binding.providerSessionId, definitions).restored, true);
});

test("persisted confirmation recovery fails closed on binding, generation, or schema drift", async () => {
  for (const patch of [
    { providerBindingId: "binding:other" },
    { recordAppliedVersion: "materialization:other" },
    { providerDefinitionsHash: "definitions:other" },
    { providerDefinitionsCount: definitions.length + 1 },
    { providerObservationKind: "thread_fork_inherited" },
    { providerRevision: "thread-start:thread:other:confirmed" }
  ]) {
    await assert.rejects(() => confirmOrRestoreCodexToolPlan({
      runtime: restartedRuntime(), store: storeWith(patch), binding, plan, request
    }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
  }
});

test("persisted confirmation recovery fails closed when materialization record or receipt is null", async () => {
  await assert.rejects(() => confirmOrRestoreCodexToolPlan({
    runtime: restartedRuntime(),
    store: { getSessionToolCatalogMaterialization: () => null },
    binding,
    plan,
    request
  }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });

  await assert.rejects(() => confirmOrRestoreCodexToolPlan({
    runtime: restartedRuntime(),
    store: { getSessionToolCatalogMaterialization: () => ({ providerReceipt: null }) },
    binding,
    plan,
    request
  }), { code: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED" });
});

test("providerContractHashFromReceipt gracefully handles null, undefined, or non-object receipts", () => {
  assert.equal(providerContractHashFromReceipt(null), null);
  assert.equal(providerContractHashFromReceipt(undefined), null);
  assert.equal(providerContractHashFromReceipt("invalid"), null);
  assert.equal(providerContractHashFromReceipt(123), null);
  assert.equal(providerContractHashFromReceipt({}), null);
});
