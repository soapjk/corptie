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

  async function storedTransitionTimelineItems({ sessionId, lastCompletedTurnId }) {
    if (!sessionId) return [];
    const items = await store.getItems(sessionId, 500);
    if (!lastCompletedTurnId) return items;
    const lastIndex = items.findLastIndex((item) => item.turnId === lastCompletedTurnId);
    return lastIndex >= 0 ? items.slice(0, lastIndex + 1) : items;
  }

  return {
    requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
    sessionTransitionCheckpoint, storedTransitionTimelineItems
  };
}
