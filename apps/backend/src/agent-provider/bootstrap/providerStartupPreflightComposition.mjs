import { ToolBootstrapBindingPreflight } from "../../application/toolBootstrapBindingPreflight.mjs";
import { CODEX_TOOL_SCHEMA_CAPABILITIES } from "../providers/codexAcpProvider.mjs";

export function createProviderStartupPreflights({ store, toolHostMaterializationCoordinator }) {
  const toolBootstrapBindingPreflight = new ToolBootstrapBindingPreflight({
    coordinator: toolHostMaterializationCoordinator,
    readCandidates: limit => store.readStartupBootstrapCandidates(limit, CODEX_TOOL_SCHEMA_CAPABILITIES.capabilityRevision),
    maxCandidates: 32,
    concurrency: 4
  });
  return { toolBootstrapBindingPreflight };
}
