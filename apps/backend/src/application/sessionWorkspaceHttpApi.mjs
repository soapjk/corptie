import { recoverSessionWorkspace } from "./sessionWorkspaceRecovery.mjs";
import { storedSessionDetail } from "./storedSessionDetail.mjs";

export function handleSessionWorkspaceHttpRequest({
  request, response, url, store, sessionApplicationService, requireSessionReference,
  ensureLogicalRouteForProviderSession, reconcileMovedWorkspaceRoutes,
  sessionWorkspaceRecoveryStatus, switchSessionWorkspace, recoverableAgentWorkDir, ensureAgentWorkDir,
  gitWorkspaces,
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
        return recoverSessionWorkspace({store, gitWorkspaces, switchSessionWorkspace, recoverableAgentWorkDir,
          ensureAgentWorkDir, emitEvent}, sessionId, status, input);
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

  return false;
}
