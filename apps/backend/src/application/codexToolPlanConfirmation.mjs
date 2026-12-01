import {
  providerContractHashFromReceipt, schemaHash,
  toolDefinitionsContractHash
} from "./hostToolCatalog.mjs";

export function codexAppliedToolProofIsCurrent(binding, record, capabilityRevision) {
  if (binding?.providerId !== "codex-app-server") return true;
  const receipt = record?.providerReceipt ?? {};
  const definitions = record?.exposurePlan?.providerDefinitions;
  const prefix = receipt.providerObservationKind === "mcp_bootstrap_call" ? "mcp-bootstrap-call:" : "mcp-tools-list:";
  const observation = receipt.providerRevision?.startsWith(prefix) && receipt.providerRevision.slice(prefix.length);
  const expectedContractHash = record?.exposurePlan?.providerContractHash
    ?? (Array.isArray(definitions) ? toolDefinitionsContractHash(definitions) : null);
  return record?.exposurePlan?.capabilityRevision === capabilityRevision
    && receipt.providerCapabilityRevision === capabilityRevision
    && Array.isArray(definitions)
    && receipt.providerDefinitionsHash === (record.exposurePlan.providerDefinitionsHash ?? schemaHash(definitions))
    && providerContractHashFromReceipt(receipt, definitions) === expectedContractHash
    && receipt.providerDefinitionsCount === definitions.length
    && ["mcp_tools_list", "mcp_bootstrap_call"].includes(receipt.providerObservationKind)
    && receipt.providerBindingId === (binding.providerBindingId ?? binding.bindingId)
    && Boolean(observation)
    && receipt.receiptId === `${prefix}${(binding.providerBindingId ?? binding.bindingId)}:${record.appliedVersion}:${observation}`;
}

