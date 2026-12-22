import { createScopedGitWorkspaceSnapshot } from "../utils/gitWorktreeInventory.mjs";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";

export function createProviderSessionRouteBootstrap({
  store, inspectGitWorkspace,
  defaultWorkspacePath, normalizeSessionId, codexPermissionsForSession
}) {
  async function ensureLogicalRouteForProviderSession(session, providerId, options = {}) {
    if (!session?.id || !providerId) return null;
    const providerThreadId = session.external?.threadId
      || session.external?.sessionId
      || normalizeSessionId(session.id);
    const existing = options.shadowCreation ? null : await store.getLogicalSessionByLegacySessionId(session.id);
    if (existing?.activeBinding) {
      if (existing.activeBinding?.providerId !== providerId || existing.activeBinding?.providerSessionId !== providerThreadId) {
        throw Object.assign(new Error("The Session route now belongs to another Provider binding."), { code: "SESSION_BINDING_CHANGED" });
      }
      return existing;
    }
    const cwd = await realpath(session.external?.cwd || session.cwd || defaultWorkspacePath());
    let repositoryId = null;
    let worktreeId = null;
    let snapshot = null;
    try {
      snapshot = await createScopedGitWorkspaceSnapshot(cwd);
      const identity = await inspectGitWorkspace(cwd);
      repositoryId = identity.repositoryId;
      worktreeId = identity.worktreeId;
    } catch {
      snapshot = null;
      // Non-Git workspaces keep a route without repository/worktree identity.
    }
    const permissions = providerId === "codex-app-server"
      ? codexPermissionsForSession(session)
      : {
          approvalPolicy: session.external?.approvalPolicy ?? options.approvalPolicy ?? null,
          sandbox: session.external?.sandbox ?? options.sandbox ?? null
        };
    try {
      const routeInput = {
        logicalSessionId: options.shadowCreation ? session.id : existing?.logicalSessionId ?? `logical:${randomUUID()}`,
        legacySessionId: session.id,
        ...(options.bindingId ? { bindingId: options.bindingId } : {}),
        providerThreadId,
        providerId,
        providerSessionId: providerThreadId,
        repositoryId,
        worktreeId,
        boundCwd: cwd,
        instructionSources: options.instructionSources ?? [],
        permissionSnapshot: {
          cwd,
          runtimeWorkspaceRoots: options.runtimeWorkspaceRoots ?? [cwd],
          approvalPolicy: options.approvalPolicy ?? permissions.approvalPolicy,
          sandboxPolicy: options.sandboxPolicy ?? (permissions.sandbox ? { type: permissions.sandbox } : null)
        },
        providerMetadata: options.providerMetadata ?? {},
        title: session.title,
        projectId: session.projectId ?? null,
        sessionKind: session.sessionKind ?? 'assistantChat',
        parentLogicalSessionId: options.parentLogicalSessionId ?? null,
        pinned: session.pinned,
        archived: session.archived
      };
      if (options.shadowCreation) {
        return await store.commitCreatedSessionReservation({ routeInput, snapshot, session }, options.shadowCreation);
      }
      return await store.commitProviderSessionRoute({ snapshot, routeInput });
    } catch (error) {
      if (options.shadowCreation) throw error;
      const raced = await store.getLogicalSessionByLegacySessionId(session.id);
      if (raced?.activeBinding?.providerId === providerId && raced.activeBinding.providerSessionId === providerThreadId) return raced;
      throw error;
    }
  }

  async function ensureLogicalRouteForCodexSession(session, appServerResponse = null) {
    if (!session?.id || !session.id.startsWith("codex:")) return null;
    return ensureLogicalRouteForProviderSession(session, "codex-app-server", appServerResponse ?? {});
  }

  return Object.freeze({ ensureLogicalRouteForProviderSession, ensureLogicalRouteForCodexSession });
}
