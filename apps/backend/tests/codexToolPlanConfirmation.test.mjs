import assert from "node:assert/strict";
import test from "node:test";
import { codexAppliedToolProofIsCurrent } from "../src/application/codexToolPlanConfirmation.mjs";
import { toolDefinitionsContractHash, schemaHash } from "../src/application/hostToolCatalog.mjs";

test("Codex readiness requires the observed MCP generation for this exact binding", () => {
  const binding = { providerId: "codex-app-server", providerBindingId: "binding" };
  const definitions = [{ name: "corptie_tool_call", inputSchema: { type: "object" } }];
  const record = { appliedVersion: "generation", exposurePlan: { capabilityRevision: "rev", providerDefinitions: definitions },
    providerReceipt: { providerBindingId: "binding", providerCapabilityRevision: "rev",
      providerRevision: "mcp-tools-list:observation", receiptId: "mcp-tools-list:binding:generation:observation",
      providerDefinitionsCount: 1, providerDefinitionsHash: schemaHash(definitions),
      providerContractHash: toolDefinitionsContractHash(definitions), providerObservationKind: "mcp_tools_list" } };
  assert.equal(codexAppliedToolProofIsCurrent(binding, record, "rev"), true);
  for (const patch of [{ providerDefinitionsHash: "wrong" }, { providerBindingId: "other" }, { providerObservationKind: "thread_start_accepted" },
    { receiptId: "mcp-tools-list:binding:stale:observation" }, { providerRevision: "thread-start:id:ok" }]) {
    assert.equal(codexAppliedToolProofIsCurrent(binding, { ...record, providerReceipt: { ...record.providerReceipt, ...patch } }, "rev"), false);
  }
});
