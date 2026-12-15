import { matchesGeneratedMcpProof } from "./toolExposurePlan.mjs";

export function codexAppliedToolProofIsCurrent(binding, record, capabilityRevision) {
  if (binding?.providerId !== "codex-app-server") return true;
  return matchesGeneratedMcpProof(record, binding.providerBindingId ?? binding.bindingId, capabilityRevision);
}

