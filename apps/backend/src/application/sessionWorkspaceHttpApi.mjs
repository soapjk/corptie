import { storedSessionDetail } from "./storedSessionDetail.mjs";

export function handleSessionWorkspaceHttpRequest({
  request, response, url, store, sessionApplicationService, requireSessionReference,
  ensureLogicalRouteForProviderSession, reconcileMovedWorkspaceRoutes,
  sessionWorkspaceRecoveryStatus, switchSessionWorkspace, recoverableAgentWorkDir, ensureAgentWorkDir,
  gitWorkspaces, switchSessionProvider, decorateSessionForClient,
  readJson, sendJson, emitEvent, errorStatus, unifiedErrorStatus
}) {
  const sessionWorkspacesMatch = url.pathname.match(/^\/sessions\/([^/]+)\/workspaces$/);
  if (request.method === "GET" && sessionWorkspacesMatch) {
    const sessionId = decodeURIComponent(sessionWorkspacesMatch[1]);
    Promise.resolve()
      .then(async () => {
        const reference = await sessionApplicationService.referenceFor(sessionId);
        const session = reference.metadata.session;
        let logical = reference.logicalSessionId
          ? await store.getLogicalSession(reference.logicalSessionId)
          : await ensureLogicalRouteForProviderSession(session, reference.providerId);
        if (!logical) {
          const error = new Error("Session workspace route not found.");
          error.code = "SESSION_NOT_FOUND";
          throw error;
        }
        const inventory = await store.readClientSessionWorkspaceInventory(logical.logicalSessionId);
        if (!inventory) throw Object.assign(new Error('Session workspace route not found.'), {code:'SESSION_NOT_FOUND'});
        sendJson(response, 200, inventory);
      })
      .catch((error) => sendJson(response, errorStatus(error, 400), { error: error.message }));
    return true;
  }

  const sessionBindingSnapshotMatch = url.pathname.match(/^\/sessions\/([^/]+)\/bindings\/([^/]+)\/snapshot$/);
  if (request.method === "GET" && sessionBindingSnapshotMatch) {
    const sessionId = decodeURIComponent(sessionBindingSnapshotMatch[1]);
    const bindingId = decodeURIComponent(sessionBindingSnapshotMatch[2]);
    void (async () => {
      const reference = await requireSessionReference(sessionId);
      const snapshot = await store.readClientBindingSnapshot(reference.sessionId, reference.logicalSessionId, bindingId);
      sendJson(response, 200, { session: storedSessionDetail(snapshot) });
    })().catch(error => sendJson(response, unifiedErrorStatus(error), {error:error.message,code:error.code??null}));
    return true;
  }

  const sessionWorkspaceSwitchMatch = url.pathname.match(/^\/sessions\/([^/]+)\/workspace\/switch$/);
  const unifiedSessionWorkspaceSwitchMatch = url.pathname.match(
    /^\/sessions\/([^/]+)\/actions\/switch-workspace$/
  );
  const sessionWorkspaceRecoveryMatch = url.pathname.match(/^\/sessions\/([^/]+)\/workspace\/recovery$/);
  if (sessionWorkspaceRecoveryMatch && request.method === "GET") {
    const sessionId = decodeURIComponent(sessionWorkspaceRecoveryMatch[1]);
    sessionWorkspaceRecoveryStatus(sessionId)
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, errorStatus(error, 400), { error: error.message }));
    return true;
  }
  if (sessionWorkspaceRecoveryMatch && request.method === "POST") {
    const sessionId = decodeURIComponent(sessionWorkspaceRecoveryMatch[1]);
    readJson(request)
      .then(async (input) => {
        const status = await sessionWorkspaceRecoveryStatus(sessionId);
        if (!status.orphaned) throw new Error("The session workspace is available and does not need recovery.");
        if (input.action === "switch") {
          if (!status.worktrees.some((item) => item.worktreeId === input.targetWorktreeId)) {
            throw new Error("Select an available Worktree from this repository.");
          }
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
            const path = await ensureAgentWorkDir(agent);
            const rebuilt = { restored: { kind: "agent-workspace", path } };
            emitEvent("SessionWorkspaceRebuilt", { sessionId, rebuilt }, { sessionId });
            return rebuilt;
          }
          const rebuilt = await gitWorkspaces.restoreMissingWorktree({
            logicalSessionId: logical.logicalSessionId
          });
          if (rebuilt.restored.worktreeId !== logical.activeWorkspaceId) {
            rebuilt.transition = await switchSessionWorkspace(sessionId, rebuilt.restored.worktreeId);
          }
          emitEvent("SessionWorkspaceRebuilt", { sessionId, rebuilt }, { sessionId });
          return rebuilt;
        }
        throw new Error("Unsupported workspace recovery action.");
      })
      .then((result) => sendJson(response, 200, result))
      .catch((error) => sendJson(response, errorStatus(error, 400), { error: error.message }));
    return true;
  }
  if (request.method === "POST" && (sessionWorkspaceSwitchMatch || unifiedSessionWorkspaceSwitchMatch)) {
    const sessionId = decodeURIComponent((sessionWorkspaceSwitchMatch || unifiedSessionWorkspaceSwitchMatch)[1]);
    readJson(request)
      .then(async (input) => {
        const targetWorkspaceId = input.targetWorkspaceId ?? input.targetWorktreeId;
        const result = await switchSessionWorkspace(
          sessionId,
          targetWorkspaceId,
          input.transitionId,
          input.continuationPrompt
        );
        sendJson(response, result.status === "waitingForTurn" ? 202 : 200, result);
      })
      .catch((error) => {
        sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
          error: error.message,
          code: error.code
        });
      });
    return true;
  }

  const sessionProviderSwitchMatch = url.pathname.match(/^\/sessions\/([^/]+)\/switch-provider$/);
  const unifiedSessionProviderSwitchMatch = url.pathname.match(
    /^\/sessions\/([^/]+)\/actions\/switch-provider$/
  );
  if (request.method === "POST" && (sessionProviderSwitchMatch || unifiedSessionProviderSwitchMatch)) {
    const sessionId = decodeURIComponent((sessionProviderSwitchMatch || unifiedSessionProviderSwitchMatch)[1]);
    readJson(request)
      .then(async (input) => {
        const result = await switchSessionProvider(
          sessionId,
          input.providerId,
          input.transitionId,
          input.expectedRoutingVersion
        );
        sendJson(response, result.status === "waitingForTurn" ? 202 : 200, result);
      })
      .catch(async (error) => {
        let current = null;
        if (error.code === "STALE_SESSION_ROUTE") {
          try {
            const stored = await store.getSession(sessionId);
            current = stored ? await decorateSessionForClient(stored) : null;
          } catch (readError) {
            sendJson(response, errorStatus(readError, 503), {error:readError.message,code:readError.code??"SESSION_READ_FAILED"});
            return;
          }
        }
        sendJson(response, errorStatus(error, unifiedErrorStatus(error)), {
          error: error.message,
          code: error.code,
          ...(error.code === "STALE_SESSION_ROUTE" ? {
            expectedRoutingVersion: error.expectedRoutingVersion ?? null,
            currentRoutingVersion: error.currentRoutingVersion ?? null,
            session: current
          } : {})
        });
      });
    return true;
  }

  return false;
}
