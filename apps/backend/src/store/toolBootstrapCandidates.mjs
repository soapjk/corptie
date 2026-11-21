import {
  TOOL_HOST_BOOTSTRAP_CONTRACT_HASH,
  TOOL_HOST_BOOTSTRAP_SCHEMA_HASH
} from "../application/hostToolCatalog.mjs";

export function readBootstrapCandidates(store, {maxCandidates, bootstrapContractHash, isSessionBusy, isAppliedProofCurrent}) {
    const candidates = [];
    for (const session of store.listSessions({ archived: false })) {
      if (isSessionBusy(session)) continue;
      const logical = store.getLogicalSessionByLegacySessionId(session.id);
      const binding = logical?.activeBinding ?? null;
      if (!binding || binding.state !== "active" || logical.archived) continue;
      const record = store.getSessionToolCatalogMaterialization(
        logical.logicalSessionId,
        binding.bindingId
      );
      const claimsCurrentBootstrap = record?.status === "applied"
        && record.appliedVersion === record.desiredVersion
        && (record.exposurePlan?.bootstrapContractHash === (bootstrapContractHash ?? TOOL_HOST_BOOTSTRAP_CONTRACT_HASH)
          || record.exposurePlan?.bootstrapSchemaHash === TOOL_HOST_BOOTSTRAP_SCHEMA_HASH);
      const appliedProofCurrent = claimsCurrentBootstrap
        && isAppliedProofCurrent({ session, logical, binding, record });
      if (appliedProofCurrent) {
        continue;
      }
      candidates.push(Object.freeze({
        session,
        logical,
        binding,
        record,
        untrustedAppliedProof: claimsCurrentBootstrap && !appliedProofCurrent
      }));
      if (candidates.length >= maxCandidates) break;
    }
    return candidates;
}
