// The native desktop routes share the same worktree and role directory recovery.
export async function recoverSessionWorkspace({
  store, gitWorkspaces, switchSessionWorkspace, recoverableAgentWorkDir, ensureAgentWorkDir, emitEvent
}, sessionId, status, input, beforeWrite = () => {}) {
  if (!status.orphaned) throw new Error("The session workspace is available and does not need recovery.");
  if (input.action === "switch") {
    if (!status.worktrees.some((item) => item.worktreeId === input.targetWorktreeId)) {
      throw new Error("Select an available Worktree from this repository.");
    }
    await beforeWrite();
    return switchSessionWorkspace(sessionId, input.targetWorktreeId);
  }
  if (input.action === "rebuild") {
    const logical = await store.getLogicalSessionByLegacySessionId(sessionId);
    if (!logical.repositoryId) {
      if (status.recoveryKind !== "agentWorkspace" || status.canRebuild !== true) {
        throw new Error("This Session workspace cannot be rebuilt safely.");
      }
      const session = await store.getSession(sessionId);
      const agent = session ? await store.getAgent(session.agentId) : null;
      const recoveryTarget = recoverableAgentWorkDir(agent, logical.activeBinding?.boundCwd);
      if (!recoveryTarget) {
        throw new Error("This Session workspace cannot be rebuilt safely.");
      }
      await beforeWrite();
      const path = await ensureAgentWorkDir(agent);
      const rebuilt = { restored: { kind: "agent-workspace", path } };
      emitEvent("SessionWorkspaceRebuilt", { sessionId, rebuilt }, { sessionId });
      return rebuilt;
    }
    await beforeWrite();
    const rebuilt = await gitWorkspaces.restoreMissingWorktree({
      logicalSessionId: logical.logicalSessionId
    });
    if (rebuilt.restored.worktreeId !== logical.activeWorkspaceId) {
      await beforeWrite();
      rebuilt.transition = await switchSessionWorkspace(sessionId, rebuilt.restored.worktreeId);
    }
    emitEvent("SessionWorkspaceRebuilt", { sessionId, rebuilt }, { sessionId });
    return rebuilt;
  }
  throw new Error("Unsupported workspace recovery action.");
}
