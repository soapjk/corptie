import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathExists } from "../utils/localPathAccess.mjs";

export function createWorkspaceTransitionContextReader({
  store, bundledAgentMemoryPath, corptieCodexRuntimePaths,
  corptieClaudeRuntimePaths
}) {
  async function requiredWorkspaceInstructionSources(cwd) {
    const candidate = join(cwd, "AGENTS.md");
    return pathExists(candidate) ? [await realpath(candidate)] : [];
  }

  async function knownGlobalInstructionSources() {
    const candidates = [
      bundledAgentMemoryPath,
      join(corptieCodexRuntimePaths.codexHome, "AGENTS.md"),
      corptieClaudeRuntimePaths.claudeMemoryPath
    ];
    const paths = [];
    for (const candidate of candidates) {
      if (!pathExists(candidate)) continue;
      paths.push(await realpath(candidate));
    }
    return [...new Set(paths)];
  }

  function sessionTransitionCheckpoint(sessionId, bindingId = null) {
    return store.readWorkspaceTransitionCheckpoint(sessionId, bindingId);
  }

  function storedTransitionTimelineItems(input) {
    return store.readWorkspaceHandoffPage(input);
  }

  return {
    requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
    sessionTransitionCheckpoint, storedTransitionTimelineItems
  };
}
