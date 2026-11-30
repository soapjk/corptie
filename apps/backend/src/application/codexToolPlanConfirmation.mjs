import {
  providerContractHashFromReceipt, schemaHash,
  toolDefinitionsContractHash
} from "./hostToolCatalog.mjs";

export function codexAppliedToolProofIsCurrent(binding, record, capabilityRevision) {
  if (binding?.providerId !== "codex-app-server") return true;
  const receipt = record?.providerReceipt ?? {};
  const definitions = record?.exposurePlan?.providerDefinitions;
  const observation = receipt.providerRevision?.startsWith("mcp-tools-list:")
    && receipt.providerRevision.slice("mcp-tools-list:".length);
  const expectedContractHash = record?.exposurePlan?.providerContractHash
    ?? (Array.isArray(definitions) ? toolDefinitionsContractHash(definitions) : null);
  return record?.exposurePlan?.capabilityRevision === capabilityRevision
    && receipt.providerCapabilityRevision === capabilityRevision
    && Array.isArray(definitions)
    && receipt.providerDefinitionsHash === (record.exposurePlan.providerDefinitionsHash ?? schemaHash(definitions))
    && providerContractHashFromReceipt(receipt, definitions) === expectedContractHash
    && receipt.providerDefinitionsCount === definitions.length
    && receipt.providerObservationKind === "mcp_tools_list"
    && receipt.providerBindingId === (binding.providerBindingId ?? binding.bindingId)
    && Boolean(observation)
    && receipt.receiptId === `mcp-tools-list:${(binding.providerBindingId ?? binding.bindingId)}:${record.appliedVersion}:${observation}`;
}

